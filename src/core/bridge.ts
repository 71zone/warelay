import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { NotSentError, ProviderUnavailableError, type Assistant, type IncomingMessage, type Logger, type MessagingAdapter } from './contracts.js';
import type { EventSink } from './events.js';
import { formatReply } from './commands/format.js';
import { COMMANDS } from './commands/table.js';
import { providerName } from './providers.js';
import { unavailableWarning } from './router.js';
import type { PendingMessage, RoutingState } from './state.js';

/** User-facing name of the messaging provider used in log lines and route errors; assistant names come from the provider that handled the message. */
export interface ProviderNames { channelName: string }

/** How long one message keeps being retried while its provider provably has not received it (ChatGPT not ready, WhatsApp offline). */
const RETRY_WINDOW_MS = 30 * 60_000;
const MAX_RETRY_DELAY_MS = 30_000;
/** A contact who waits this long for an answer gets a short "still working" note, then another every WAIT_NOTICE_EVERY_MS, at most WAIT_NOTICE_MAX in all. */
const WAIT_NOTICE_FIRST_MS = 45_000;
const WAIT_NOTICE_EVERY_MS = 60_000;
const WAIT_NOTICE_MAX = 5;
/** The owner hears about the same kind of problem at most this often, so a stuck assistant is one alert and not a flood. */
const ALERT_THROTTLE_MS = 10 * 60_000;

function describe(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/** One short line for the contact: internal advice after the first sentence ("Inspect the saved conversation...") means nothing to them. */
function failureNotice(assistantName: string, replied: boolean, detail: string): string {
  const reason = (detail.match(/^.*?[.!?](?=\s|$)/s)?.[0] ?? detail).replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').slice(0, 160);
  return replied
    ? `${assistantName} replied, but I could not deliver it: ${reason}. Please ask again.`
    : `${assistantName} did not return a reply: ${reason}. Please ask again.`;
}

/** The "still working" notes, cycled so repeated waits do not read as a stuck bot. */
function waitNotice(assistantName: string, index: number): string {
  return [
    `Still working on it. ${assistantName} is taking longer than usual.`,
    `Still waiting for ${assistantName}. I will send the answer as soon as it arrives.`,
    'Still on it. This one is slow, thanks for your patience.',
  ][index % 3]!;
}

export class Bridge {
  private queue: Promise<void> = Promise.resolve();
  private readonly contactQueues = new Map<string, Promise<void>>();
  private replaying: Promise<void> = Promise.resolve();
  private armed = false;
  private readonly pendingReceipts = new Set<Promise<void>>();
  /** Journal keys of the messages this process has accepted and not finished, so a replay never queues one of them a second time. */
  private readonly active = new Set<string>();
  constructor(private readonly store: RoutingState, private readonly assistant: Assistant, private readonly channel: MessagingAdapter, private readonly logger: Logger, private readonly names: ProviderNames, private readonly now: () => number = Date.now, private readonly events: EventSink = () => {}, private readonly notifyOwner: (text: string) => Promise<void> = async () => {}) {}
  private readonly alertedAt = new Map<string, number>();
  arm(): void { this.armed = true; }
  disarm(): void { this.armed = false; }
  isArmed(): boolean { return this.armed; }
  async idle(): Promise<void> {
    await this.replaying;
    await this.queue;
    await Promise.allSettled([...this.pendingReceipts]);
  }
  /** Waits for any replaying or in-flight delivery of `contactId` so commands never mutate a conversation mid-delivery. */
  async contactIdle(contactId: string): Promise<void> {
    await this.replaying;
    await (this.contactQueues.get(this.store.canonicalId(contactId)) ?? Promise.resolve());
  }
  /**
   * Accepts a message of an enabled contact while forwarding is on (or wanted: a bridge that stopped on an error is re-armed by the watchdog). The message is
   * written to the pending queue first and leaves it only when its delivery finishes, so a crash or restart before the reply cannot lose it (see replay).
   */
  receive(message: IncomingMessage): void {
    if (!this.store.route(message.contact.id)?.enabled || !(this.armed || this.store.isRunning())) return;
    if (!message.text.trim() && message.attachments.length === 0) return;
    const conversation = this.store.conversationTarget(message.contact.id, message.conversation);
    const saved = this.store.addPending({ contactId: message.contact.id, messageId: message.id, text: message.text, attachments: message.attachments.map(attachment => ({ ...attachment })), conversation });
    this.enqueue(message, conversation, saved);
  }
  /**
   * Delivers what is still pending: messages accepted earlier whose delivery never finished (restart, crash, forwarding stopped on an error). Call it once
   * forwarding is armed. Entries the journal records as finished, older than 24 hours or whose files are gone are dropped. Several pending messages of one contact
   * for the same conversation become one prompt, oldest first. Read receipts are not repeated for them.
   */
  replay(): void {
    this.replaying = this.replaying.then(() => this.replayPending()).catch(error => this.logger(`Could not replay unanswered messages: ${describe(error)}`));
  }
  private async replayPending(): Promise<void> {
    const groups = new Map<string, PendingMessage[]>();
    for (const entry of await this.store.pendingMessages()) {
      if (this.active.has(`${entry.contactId}:${entry.messageId}`)) continue;
      const group = JSON.stringify([entry.contactId, entry.conversation]);
      groups.set(group, [...groups.get(group) ?? [], entry]);
    }
    for (const entries of groups.values()) {
      const contactId = entries[0]!.contactId;
      const route = this.store.route(contactId);
      if (!route?.enabled) continue;
      const usable: PendingMessage[] = [];
      for (const entry of entries) {
        const missing = entry.attachments.find(attachment => !existsSync(attachment.path));
        if (missing) {
          this.logger(`Dropped an unanswered message from ${route.name}: its attachment ${missing.fileName} is no longer on disk.`);
          await this.store.removePending(contactId, entry.messageId);
        } else usable.push(entry);
      }
      const newest = usable.at(-1);
      const oldest = usable[0];
      if (!newest || !oldest) continue;
      let entry = newest;
      if (usable.length > 1) {
        entry = { contactId, messageId: newest.messageId, conversation: newest.conversation, text: usable.map(item => item.text).filter(text => text.length > 0).join('\n\n'), attachments: usable.flatMap(item => item.attachments), receivedAt: oldest.receivedAt };
        await this.store.combinePending(contactId, usable.map(item => item.messageId), entry);
      }
      this.logger(`Replaying ${usable.length} unanswered message${usable.length === 1 ? '' : 's'} from ${route.name}.`);
      this.enqueue({ id: entry.messageId, contact: { id: contactId, name: route.name }, text: entry.text, attachments: entry.attachments, acknowledge: async () => {} }, entry.conversation, Promise.resolve());
    }
    if (groups.size === 0) this.logger('Checked for unanswered messages: none pending.');
  }
  private enqueue(message: IncomingMessage, conversation: string | null, saved: Promise<void>): void {
    const contactKey = this.store.canonicalId(message.contact.id);
    const key = `${contactKey}:${message.id}`;
    this.active.add(key);
    const run = this.queue.then(async () => {
      try { await saved; await this.forward(message, conversation); }
      finally { this.active.delete(key); }
    }).catch(error => {
      this.disarm();
      this.logger(`Bridge stopped forwarding: ${error instanceof Error ? error.message : String(error)}`);
      void this.alertOwner('stopped', `Warelay stopped forwarding: ${describe(error)} Messages are not being answered until it is restarted.`);
    }).finally(() => {
      if (this.contactQueues.get(contactKey) === run) this.contactQueues.delete(contactKey);
    });
    this.queue = run;
    this.contactQueues.set(contactKey, run);
  }
  /** `recorded` is the conversation the message was addressed to when it was accepted; null lets the delivery pick the contact's active one. */
  private async forward(message: IncomingMessage, recorded: string | null): Promise<void> {
    const { channelName } = this.names;
    const contactId = message.contact.id;
    if (!this.armed || !this.store.route(contactId)?.enabled) return;
    const key = `${contactId}:${message.id}`;
    if (!await this.store.claim(key, contactId)) { await this.store.removePending(contactId, message.id); return; }
    const resolved = await this.store.resolveConversation(contactId, recorded);
    if (!this.armed || !resolved?.route.enabled) { await this.store.finish(key, contactId, 'failed'); return; }
    const { route, conversation } = resolved;
    const started = performance.now();
    let accepted = false;
    let replied = false;
    const provider = this.store.providerOf(contactId);
    const assistantName = providerName(provider);
    const emit = (event: Record<string, unknown>): void => this.events({ t: Date.now(), contactId, name: route.name, ...event } as Parameters<EventSink>[0]);
    try {
      emit({ type: 'forward_start', messageId: message.id, provider, conversation: conversation.id });
      this.logger(`Forwarding a message from ${route.name} to ${assistantName}.`);
      const response = await this.withWaitNotices(contactId, route.name, assistantName, () => this.assistant.reply({
        provider,
        refs: this.store.providerRefs(contactId, conversation.id),
        history: this.store.turns(contactId, conversation.id),
        text: message.text,
        attachments: message.attachments,
        onConversation: (next, ref) => this.store.conversation(contactId, conversation.id, next, ref),
        onSubmitted: async submittedBy => {
          accepted = true;
          await this.remember(contactId, conversation.id, { role: 'user', provider: submittedBy, text: message.text || '[attachment]' });
          const receiptStarted = performance.now();
          emit({ type: 'accepted', messageId: message.id, provider: submittedBy, ms: Math.round(receiptStarted - started) });
          this.logger(`${providerName(submittedBy)} accepted the message from ${route.name} after ${Math.round(receiptStarted - started)}ms; sending ${channelName} read receipt.`);
          const receipt = (async () => {
            try {
              await message.acknowledge();
              this.logger(`${channelName} read receipt sent for ${route.name} in ${Math.round(performance.now() - receiptStarted)}ms.`);
            } catch (error) {
              this.logger(`${channelName} read receipt failed for ${route.name}: ${error instanceof Error ? error.message : String(error)}`);
            }
          })();
          this.pendingReceipts.add(receipt);
          void receipt.then(() => this.pendingReceipts.delete(receipt), () => this.pendingReceipts.delete(receipt));
        },
      }));
      replied = true;
      const responder = providerName(response.provider);
      emit({ type: 'reply_ready', messageId: message.id, provider: response.provider, ms: Math.round(performance.now() - started), chars: response.text.length });
      this.logger(`${responder} reply ready for ${route.name} after ${Math.round(performance.now() - started)}ms.`);
      await this.store.conversation(contactId, conversation.id, response.provider, response.conversationRef);
      const blocks = response.blocks ?? [{ type: 'markdown' as const, text: response.text }];
      if (!response.text.trim() && !blocks.some(block => block.type === 'attachment')) throw new Error(`${responder} returned an empty response.`);
      await this.remember(contactId, conversation.id, { role: 'assistant', provider: response.provider, text: response.text });
      if (!this.armed || !this.store.route(contactId)?.enabled) throw new Error(`Forwarding paused before reply delivery. Response remains in ${responder}.`);
      const sendStarted = performance.now();
      this.logger(`Sending ${channelName} reply to ${route.name}.`);
      const sentIds: string[] = [];
      try {
        sentIds.push(...await this.retryUnsent(route.name, () => channelName, () => this.channel.sendReply(contactId, [{ type: 'markdown', text: `[${responder.toUpperCase()}]` }])));
        sentIds.push(...await this.retryUnsent(route.name, () => channelName, () => this.channel.sendReply(contactId, blocks)));
      } finally {
        await this.rememberReplies(contactId, conversation.id, sentIds);
      }
      await this.store.finish(key, contactId, 'done');
      emit({ type: 'sent', messageId: message.id, provider: response.provider, sendMs: Math.round(performance.now() - sendStarted), totalMs: Math.round(performance.now() - started) });
      this.logger(`Reply sent to ${route.name}; ${channelName} send ${Math.round(performance.now() - sendStarted)}ms, total ${Math.round(performance.now() - started)}ms.`);
    } catch (error) {
      const detail = describe(error);
      await this.store.finish(key, contactId, 'failed');
      emit({ type: 'failed', messageId: message.id, provider, stage: error instanceof ProviderUnavailableError ? 'unavailable' : accepted ? 'after_accept' : 'before_accept', ms: Math.round(performance.now() - started), error: detail.slice(0, 300) });
      if (error instanceof ProviderUnavailableError) {
        // Nothing was sent anywhere, but the session itself is healthy: tell the contact once, never replay, keep it enabled.
        this.logger(`${detail} The message from ${route.name} was not sent and will not be replayed; ${route.name} stays enabled.`);
        await this.tellContact(contactId, route.name, formatReply(unavailableWarning(error, this.now()), COMMANDS));
        await this.alertOwner(`${provider}:unavailable`, `${assistantName} cannot answer ${route.name}: ${detail} ${route.name} was told to switch with /model.`);
        return;
      }
      if (accepted) {
        // The prompt is already in the assistant, so replaying it could duplicate it, but the session itself is healthy: later messages still flow.
        this.logger(`No reply was delivered to ${route.name}: ${detail} The ${assistantName} conversation may still hold the answer; the message was not replayed and ${route.name} stays enabled.`);
        await this.tellContact(contactId, route.name, failureNotice(assistantName, replied, detail));
        await this.alertOwner(`${provider}:${detail.replace(/\d+/g, 'N').slice(0, 80)}`, `No reply reached ${route.name} from ${assistantName}: ${detail} The message was not replayed; ${route.name} stays enabled.`);
        return;
      }
      await this.store.pause(contactId, detail);
      this.logger(`Paused ${route.name}: ${detail} Inspect ${channelName} and ${assistantName} before enabling again. No automatic replay.`);
      await this.alertOwner(`${provider}:paused:${contactId}`, `${route.name} is paused and its message got no answer: ${detail} Fix the cause, then send /enable ${contactId.split('@')[0]} here.`);
    }
  }
  /** Keeps a turn for provider handoff. A log that cannot be written never fails a message. */
  private async remember(contactId: string, conversationId: string, turn: Parameters<RoutingState['recordTurn']>[2]): Promise<void> {
    try { await this.store.recordTurn(contactId, conversationId, turn); }
    catch (error) { this.logger(`Could not save the recent conversation for handoff: ${describe(error)}`); }
  }
  /** Keeps the ids of the messages sent for a conversation, so a quoted reply can be routed back to it. Never fails a delivered message. */
  private async rememberReplies(contactId: string, conversationId: string, ids: readonly string[]): Promise<void> {
    try { await this.store.recordReplyIds(contactId, conversationId, ids); }
    catch (error) { this.logger(`Could not remember which messages answered this conversation: ${describe(error)}`); }
  }
  /**
   * Tells the contact, once, that their message got no answer. Not retried (a retry loop would repeat the notice) and never for a deliberate pause. Its own failure
   * is only logged: the original failure is already recorded and later messages must still flow.
   */
  private async tellContact(contactId: string, name: string, text: string): Promise<void> {
    if (!this.armed || !this.store.route(contactId)?.enabled) return;
    try { await this.channel.sendReply(contactId, [{ type: 'markdown', text }]); }
    catch (error) { this.logger(`Could not send a notice to ${name}: ${describe(error)}`); }
  }
  /** Sends the contact a short "still working" note while `run` is pending, so a long wait does not look like silence. The notes stop when `run` settles. */
  private async withWaitNotices<T>(contactId: string, name: string, assistantName: string, run: () => Promise<T>): Promise<T> {
    let stopped = false;
    let sent = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (delay: number): void => {
      timer = setTimeout(() => {
        if (stopped) return;
        const index = sent++;
        void this.tellContact(contactId, name, waitNotice(assistantName, index)).finally(() => { if (!stopped && sent < WAIT_NOTICE_MAX) schedule(WAIT_NOTICE_EVERY_MS); });
      }, delay);
    };
    schedule(WAIT_NOTICE_FIRST_MS);
    try { return await run(); } finally { stopped = true; clearTimeout(timer); }
  }
  /** Tells the owner, in their own chat, that something needs attention. Throttled per `key`; its own failure is only logged. */
  private async alertOwner(key: string, text: string): Promise<void> {
    const last = this.alertedAt.get(key);
    const now = this.now();
    if (last !== undefined && now - last < ALERT_THROTTLE_MS) return;
    this.alertedAt.set(key, now);
    try { await this.notifyOwner(`Warelay alert: ${text}`); }
    catch (error) { this.logger(`Could not alert the owner: ${describe(error)}`); }
  }
  /**
   * Runs `operation`, repeating it while it fails with NotSentError (the provider provably never got the message), backing off up to 30s and
   * running `repair` between attempts. Any other failure, a disarmed bridge or an expired retry window ends the loop with the last error.
   */
  private async retryUnsent<T>(contact: string, provider: () => string, operation: () => Promise<T>, repair?: () => Promise<void>): Promise<T> {
    const began = Date.now();
    for (let attempt = 1; ; attempt++) {
      try { return await operation(); }
      catch (error) {
        if (!(error instanceof NotSentError) || !this.armed || Date.now() - began >= RETRY_WINDOW_MS) throw error;
        if (attempt === 1 || attempt % 5 === 0) this.events({ t: Date.now(), contactId: '', name: contact, type: 'retry', provider: provider(), error: describe(error).slice(0, 300) });
        if (attempt === 1) void this.alertOwner(`${provider()}:notready`, `${provider()} is not ready for ${contact}: ${describe(error)} Retrying on its own for up to 30 minutes.`);
        if (attempt === 1 || attempt % 5 === 0) this.logger(`${provider()} is not ready (${describe(error)}); retrying the message for ${contact} on its own. Nothing was sent yet.`);
        await sleep(Math.min(2000 * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS));
        if (repair) {
          try { await repair(); }
          catch (repairError) { if (attempt === 1 || attempt % 5 === 0) this.logger(`${provider()} repair attempt failed: ${describe(repairError)}`); }
        }
      }
    }
  }
}
