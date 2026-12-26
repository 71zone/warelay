import { setTimeout as sleep } from 'node:timers/promises';
import {
  ContactPageError, NotSentError, ProviderUnavailableError, UsageLimitError,
  type Assistant, type AssistantAdapter, type AssistantSettings, type Logger, type ProviderId,
} from './contracts.js';
import { handoffPrompt } from './handoff.js';
import { DEFAULT_COOLDOWN_MS, formatClock, NOT_READY_COOLDOWN_MS, providerName } from './providers.js';

/** What the router needs from persisted state: enabled providers, retry count and the per-provider paused-until times. */
export interface RouterPort {
  settings(): AssistantSettings;
  limitedUntil(provider: ProviderId): number | null;
  markLimited(provider: ProviderId, until: number): Promise<void>;
}
export interface RouterOptions {
  adapters: readonly AssistantAdapter[];
  port: RouterPort;
  logger: Logger;
  now?: () => number;
  /** Pause between retries of a send that provably did not leave; injectable for tests. */
  pause?: (ms: number) => Promise<void>;
}

const RETRY_PAUSE_MS = 2000;

interface CooldownInfo { until: number; reason: 'limit' | 'not-ready'; resetAt: number | null }

function unavailableLog(provider: ProviderId, reason: 'limit' | 'not-ready', resetAt: number | null, now: number): string {
  const name = providerName(provider);
  if (reason === 'not-ready') return `${name} is not answering right now.`;
  return resetAt === null
    ? `${name} has reached its usage limit.`
    : `${name} has reached its usage limit; it resets at ${formatClock(resetAt, now)}.`;
}

/** Warning message sent to a contact when their chosen assistant is paused due to a usage limit or repeated failures, or cannot open their chat. */
export function unavailableWarning(error: Pick<ProviderUnavailableError, 'provider' | 'resetAt' | 'reason'>, now = Date.now()): string {
  const name = providerName(error.provider);
  if (error.reason === 'chat') {
    return `I could not open your chat on **${name}**. Try again in a few minutes, start a new chat with /new or switch with /model.`;
  }
  if (error.reason === 'not-ready') {
    return `**${name}** is not answering right now. Try again in a few minutes or switch with /model.`;
  }
  return error.resetAt === null
    ? `**${name}** has reached its usage limit. Switch with /model.`
    : `**${name}** has reached its usage limit. It should work again after ${formatClock(error.resetAt, now)}. Switch with /model.`;
}

/**
 * Routes each message to the single provider chosen by the caller. No automatic fallback is performed: if the chosen
 * provider hits its usage limit or keeps failing before accepting the prompt, it is paused globally and
 * {@link ProviderUnavailableError} is thrown. A failure of the contact's own chat or project pauses nothing. Providers other than the default start only when first needed.
 */
export function createAssistantRouter(options: RouterOptions): Assistant {
  const { port, logger } = options;
  const now = options.now ?? Date.now;
  const pause = options.pause ?? (async (ms: number) => { await sleep(ms); });
  const adapters = new Map(options.adapters.map(adapter => [adapter.id, adapter]));
  const started = new Set<ProviderId>();
  const cooldowns = new Map<ProviderId, CooldownInfo>();

  const configured = (): AssistantAdapter[] => port.settings().providers.flatMap(id => adapters.get(id) ?? []);
  const usable = (): AssistantAdapter[] => configured().filter(adapter => port.limitedUntil(adapter.id) === null);
  const adapterOf = (id: ProviderId): AssistantAdapter => {
    const adapter = adapters.get(id);
    if (!adapter) throw new Error(`Unknown assistant "${id}".`);
    return adapter;
  };
  async function launch(adapter: AssistantAdapter): Promise<void> {
    await adapter.start();
    started.add(adapter.id);
  }
  function unavailableError(provider: ProviderId, reason: 'limit' | 'not-ready', resetAt: number | null): ProviderUnavailableError {
    return new ProviderUnavailableError(provider, resetAt, reason, unavailableLog(provider, reason, resetAt, now()));
  }

  return {
    async start(): Promise<void> {
      const all = configured();
      const first = usable()[0] ?? all[0];
      if (!first) throw new Error('No assistant is configured.');
      await launch(first);
      for (const adapter of all) {
        if (adapter === first || !started.has(adapter.id)) continue;
        try { await launch(adapter); } catch (error) { logger(`${providerName(adapter.id)} could not be checked: ${error instanceof Error ? error.message : String(error)}`); }
      }
    },
    async stop(): Promise<void> {
      const results = await Promise.allSettled([...adapters.values()].map(adapter => adapter.stop()));
      started.clear();
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
    listProjects: (provider, signal) => adapterOf(provider).listProjects(signal),
    check: (provider, conversationRef, signal) => adapterOf(provider).check(conversationRef, signal),
    async reply(input) {
      if (!port.settings().providers.includes(input.provider)) throw new Error(`Assistant "${input.provider}" is not enabled.`);
      const adapter = adapterOf(input.provider);
      const existingLimit = port.limitedUntil(adapter.id);
      if (existingLimit !== null) {
        const info = cooldowns.get(adapter.id);
        const reason = info && info.until === existingLimit ? info.reason : 'limit';
        const resetAt = info && info.until === existingLimit ? info.resetAt : existingLimit;
        throw unavailableError(adapter.id, reason, resetAt);
      }
      const name = providerName(adapter.id);
      for (let failures = 0; ;) {
        let accepted = false;
        try {
          if (!started.has(adapter.id)) {
            try { await launch(adapter); }
            catch (error) { throw error instanceof NotSentError ? error : new NotSentError(error instanceof Error ? error.message : String(error), { cause: error }); }
          }
          const refs = input.refs[adapter.id] ?? { conversationRef: null, projectRef: null };
          const text = handoffPrompt({
            provider: adapter.id, history: input.history, continuing: refs.conversationRef !== null, now: now(), text: input.text,
            conversations: Object.values(input.refs).some(held => held.conversationRef !== null),
          });
          const result = await adapter.reply({
            conversationRef: refs.conversationRef, projectRef: refs.projectRef, text, attachments: input.attachments,
            onConversation: ref => input.onConversation(adapter.id, ref),
            onSubmitting: input.onSubmitting,
            onSubmitted: async () => { accepted = true; await input.onSubmitted(adapter.id); },
          });
          return { provider: adapter.id, ...result };
        } catch (error) {
          if (error instanceof UsageLimitError) {
            const until = error.resetAt ?? now() + DEFAULT_COOLDOWN_MS;
            cooldowns.set(adapter.id, { until, reason: 'limit', resetAt: error.resetAt });
            await port.markLimited(adapter.id, until);
            logger(`${name} reached its usage limit${error.resetAt === null ? '' : `; it resets at ${formatClock(until, now())}`}.${accepted ? ' This reply is lost.' : ''}`);
            if (accepted) throw error;
            throw unavailableError(adapter.id, 'limit', error.resetAt);
          }
          if (!(error instanceof NotSentError) || accepted) throw error;
          const retries = port.settings().retriesBeforeFallback;
          if (++failures <= retries) {
            logger(`${name} is not ready (${error.message}); trying again (${failures} of ${retries}). Nothing was sent yet.`);
            await pause(RETRY_PAUSE_MS * 2 ** (failures - 1));
            await adapter.start().then(() => { started.add(adapter.id); }, () => undefined);
            continue;
          }
          if (error instanceof ContactPageError) {
            logger(`${name} could not open this contact's chat (${error.message}). Nothing was sent; other contacts are not affected.`);
            throw new ProviderUnavailableError(adapter.id, null, 'chat', `${name} could not open this contact's chat: ${error.message}`);
          }
          const until = now() + NOT_READY_COOLDOWN_MS;
          cooldowns.set(adapter.id, { until, reason: 'not-ready', resetAt: until });
          await port.markLimited(adapter.id, until);
          logger(`${name} still is not ready (${error.message}); pausing it for ${Math.round(NOT_READY_COOLDOWN_MS / 60_000)} minutes. Nothing was sent to ${name}.`);
          throw unavailableError(adapter.id, 'not-ready', until);
        }
      }
    },
  };
}
