import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/core/bridge.js';
import { AllProvidersLimitedError, NotSentError, UsageLimitError, type AssistantAdapter, type AssistantReferencePolicy, type IncomingMessage, type ProviderRefs, type Turn } from '../src/core/contracts.js';
import { createFallbackAssistant } from '../src/core/fallback.js';
import type { RoutingState } from '../src/core/state.js';
import { chatgptReferences } from '../src/adapters/chatgpt/references.js';
import { fakeAdapter, fakeChannel, loadState, providerNames, saveConversation, withDirectory } from './support/core-fixtures.js';

const claudeReferences: AssistantReferencePolicy = {
  normalizeProject: ref => ref,
  normalizeConversation: ref => { if (!/^https:\/\/claude\.ai\/chat\/[\w-]+$/.test(ref)) throw new Error('Not a Claude chat.'); return ref; },
};
const references = { chatgpt: chatgptReferences, claude: claudeReferences };
const alice = { id: '11111111111@s.whatsapp.net', name: 'Alice' };
const minute = 60_000;
const incoming = (id: string, text = `Question ${id}`): IncomingMessage => ({ id, contact: alice, text, attachments: [], acknowledge: async () => {} });

interface Call { provider: string; text: string; conversationRef: string | null }
/** A provider that answers `Answer <n> from <id>`; `script` may throw before or after acceptance. */
function provider(id: string, calls: Call[], script: (call: Call, accepted: () => Promise<void>) => Promise<void> = async () => {}): AssistantAdapter {
  let chats = 0;
  return fakeAdapter({
    id, references: references[id as 'chatgpt'],
    reply: async input => {
      const call = { provider: id, text: input.text, conversationRef: input.conversationRef };
      calls.push(call);
      await script(call, async () => { await input.onSubmitted(); });
      const ref = input.conversationRef ?? (id === 'chatgpt' ? `https://chatgpt.com/c/c${++chats}` : `https://claude.ai/chat/k${++chats}`);
      await input.onConversation(ref); await input.onSubmitted();
      return { conversationRef: ref, text: `Answer from ${id}` };
    },
  });
}

async function fixture(run: (store: RoutingState, time: { now: number }) => Promise<void>): Promise<void> {
  const time = { now: 1_000 * minute };
  await withDirectory(async directory => {
    const store = await loadState(directory, () => time.now, references);
    await store.enable(alice);
    await store.setSettings({ providers: ['chatgpt', 'claude'], retriesBeforeFallback: 1, options: {} });
    await run(store, time);
  }, 'warelay-fallback-');
}
const routerOf = (store: RoutingState, adapters: AssistantAdapter[], time: { now: number }, logs: string[] = []) =>
  createFallbackAssistant({ adapters, port: store, logger: text => logs.push(text), now: () => time.now, pause: async () => {} });
const refsOf = (store: RoutingState): Record<string, ProviderRefs> => store.providerRefs(alice.id);
const send = (store: RoutingState, assistant: ReturnType<typeof routerOf>, text: string, history: Turn[] = []) => assistant.reply({
  refs: refsOf(store), history, text, attachments: [], onProvider: () => {}, onSubmitted: async () => {},
  onConversation: (provider, ref) => saveConversation(store, alice.id, provider, ref),
});

test('a usage limit before acceptance moves the same message to the next provider until the reset time, then the first is used again', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const resetAt = time.now + 90 * minute;
    let limited = true;
    const assistant = routerOf(store, [provider('chatgpt', calls, async () => { if (limited) throw new UsageLimitError('chatgpt', resetAt, 'limit'); }), provider('claude', calls)], time);
    assert.equal((await send(store, assistant, 'hello')).provider, 'claude');
    assert.deepEqual(calls.map(call => [call.provider, call.text]), [['chatgpt', 'hello'], ['claude', 'hello']]);
    assert.equal(store.limitedUntil('chatgpt'), resetAt);
    assert.equal((await send(store, assistant, 'again')).provider, 'claude');
    assert.equal(calls.length, 3, 'the limited provider is not tried again before its reset');
    limited = false; time.now = resetAt + 1;
    assert.equal((await send(store, assistant, 'later')).provider, 'chatgpt');
  });
});

test('a limit hit after the prompt was accepted fails that reply but sends later messages to the next provider; the prompt is never resent', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const assistant = routerOf(store, [provider('chatgpt', calls, async (_call, accepted) => { await accepted(); throw new UsageLimitError('chatgpt', null, 'limit mid-reply'); }), provider('claude', calls)], time);
    await assert.rejects(send(store, assistant, 'one'), UsageLimitError);
    assert.deepEqual(calls.map(call => call.provider), ['chatgpt']);
    assert.equal(store.limitedUntil('chatgpt'), time.now + 30 * minute, 'no reset shown: the default cooldown applies');
    assert.equal((await send(store, assistant, 'two')).provider, 'claude');
  });
});

test('a send that provably did not leave is retried, then the next provider takes over; the last provider is never abandoned', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const down = (id: string) => provider(id, calls, async () => { throw new NotSentError('composer missing'); });
    const assistant = routerOf(store, [down('chatgpt'), provider('claude', calls)], time);
    assert.equal((await send(store, assistant, 'hi')).provider, 'claude');
    assert.deepEqual(calls.map(call => call.provider), ['chatgpt', 'chatgpt', 'claude'], 'one retry configured');
    const alone = routerOf(store, [down('chatgpt'), down('claude')], { now: time.now + 31 * minute });
    await assert.rejects(send(store, alone, 'hi'), NotSentError);
  });
});

test('when every provider is limited the error names the soonest reset and the bridge tells the contact without pausing it', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const limit = (id: string, at: number) => provider(id, calls, async () => { throw new UsageLimitError(id, at, 'limit'); });
    const assistant = routerOf(store, [limit('chatgpt', time.now + 60 * minute), limit('claude', time.now + 20 * minute)], time);
    const error = await send(store, assistant, 'hi').catch((reason: unknown) => reason);
    assert.ok(error instanceof AllProvidersLimitedError);
    assert.equal(error.resetAt, time.now + 20 * minute);
    assert.match(error.message, /ChatGPT and Claude have reached their usage limits/);
    const sent: string[] = [];
    const bridge = new Bridge(store, assistant, fakeChannel({ sendText: async (_id, text) => { sent.push(text); } }), () => {}, providerNames);
    bridge.arm(); bridge.receive(incoming('m1')); await bridge.idle();
    assert.equal(calls.length, 2, 'the bridge did not ask a limited provider again');
    assert.deepEqual(sent, [error.message]);
    assert.equal(store.route(alice.id)?.enabled, true);
  });
});

