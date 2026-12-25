import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createPolicyStore } from '../src/adapters/storage/policy-file.js';
import { Application } from '../src/core/application.js';
import { Bridge } from '../src/core/bridge.js';
import { buildState } from '../src/interfaces/http/view.js';
import { ContactPageError, NotSentError, ProviderUnavailableError, UsageLimitError, type AssistantAdapter, type AssistantReferencePolicy, type IncomingMessage, type ProviderRefs, type Turn } from '../src/core/contracts.js';
import { POLICY_FILE } from '../src/core/policy.js';
import { NOT_READY_COOLDOWN_MS, DEFAULT_COOLDOWN_MS } from '../src/core/providers.js';
import { createAssistantRouter } from '../src/core/router.js';
import type { RoutingState } from '../src/core/state.js';
import { chatgptReferences } from '../src/adapters/chatgpt/references.js';
import { fakeAdapter, fakeChannel, loadState, providerNames, replyText, saveConversation, withDirectory } from './support/core-fixtures.js';

const claudeReferences: AssistantReferencePolicy = {
  normalizeProject: ref => ref,
  normalizeConversation: ref => { if (!/^https:\/\/claude\.ai\/chat\/[\w-]+$/.test(ref)) throw new Error('Not a Claude chat.'); return ref; },
};
const references = { chatgpt: chatgptReferences, claude: claudeReferences };
const alice = { id: '11111111111@s.whatsapp.net', name: 'Alice' };
const bob = { id: '22222222222@s.whatsapp.net', name: 'Bob' };
const minute = 60_000;
const incoming = (id: string, contact = alice, text = `Question ${id}`): IncomingMessage => ({ id, contact, text, attachments: [], acknowledge: async () => {} });

interface Call { provider: string; text: string; conversationRef: string | null }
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

async function fixture(run: (store: RoutingState, time: { now: number }, directory: string) => Promise<void>): Promise<void> {
  const time = { now: 1_000 * minute };
  await withDirectory(async directory => {
    const store = await loadState(directory, () => time.now, references);
    await store.enable(alice);
    await store.enable(bob);
    await store.setSettings({ providers: ['chatgpt', 'claude'], retriesBeforeFallback: 1, options: {} });
    await run(store, time, directory);
  }, 'warelay-router-');
}

const routerOf = (store: RoutingState, adapters: AssistantAdapter[], time: { now: number }, logs: string[] = []) =>
  createAssistantRouter({ adapters, port: store, logger: text => logs.push(text), now: () => time.now, pause: async () => {} });

const send = (store: RoutingState, assistant: ReturnType<typeof routerOf>, chosen: string, text: string, history: Turn[] = []) => assistant.reply({
  provider: chosen,
  refs: store.providerRefs(alice.id) as Record<string, ProviderRefs>,
  history,
  text,
  attachments: [],
  onSubmitting: async () => {},
  onSubmitted: async () => {},
  onConversation: (p, ref) => saveConversation(store, alice.id, p, ref),
});

test('a message goes only to the contact own assistant and never falls back when limited; global limit warns other contacts on the same assistant without a browser call', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const resetAt = time.now + 90 * minute;
    let limited = true;
    await store.setProvider(bob.id, 'claude');

    const chatgpt = provider('chatgpt', calls, async () => { if (limited) throw new UsageLimitError('chatgpt', resetAt, 'limit'); });
    const claude = provider('claude', calls);
    const assistant = routerOf(store, [chatgpt, claude], time);

    const sent: Array<[string, string]> = [];
    const bridge = new Bridge(store, assistant, fakeChannel({ sendText: async (id, text) => { sent.push([id, text]); } }), () => {}, providerNames, () => time.now);
    bridge.arm();

    // Alice (default: chatgpt) hits ChatGPT's limit -> warned, never routed to Claude.
    bridge.receive(incoming('a1', alice, 'hello'));
    await bridge.idle();
    assert.deepEqual(calls.map(call => call.provider), ['chatgpt']);
    assert.equal(store.limitedUntil('chatgpt'), resetAt);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.[0], alice.id);
    assert.match(sent[0]?.[1] ?? '', /\*\*ChatGPT\*\* has reached its usage limit\. It should work again after .*\. Switch with `\/model`\./);
    assert.equal(store.route(alice.id)?.enabled, true);
    assert.deepEqual(await store.pendingMessages(), []);

    // A third contact (or Alice again) on ChatGPT is warned immediately without touching the browser.
    const carol = { id: '33333333333@s.whatsapp.net', name: 'Carol' };
    await store.enable(carol);
    bridge.receive(incoming('c1', carol, 'hi'));
    await bridge.idle();
    assert.equal(calls.length, 1, 'no browser call while ChatGPT is globally limited');
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.[0], carol.id);
    assert.match(sent[1]?.[1] ?? '', /\*\*ChatGPT\*\* has reached its usage limit\./);

    // Bob on Claude is unaffected and receives the [CLAUDE] label bubble before the reply.
    bridge.receive(incoming('b1', bob, 'bonjour'));
    await bridge.idle();
    assert.deepEqual(calls.map(call => call.provider), ['chatgpt', 'claude']);
    assert.deepEqual(sent.slice(2), [[bob.id, '[CLAUDE]'], [bob.id, 'Answer from claude']]);

    // After reset time passes, ChatGPT works again for Alice and sends [CHATGPT] before the reply.
    limited = false;
    time.now = resetAt + 1;
    bridge.receive(incoming('a2', alice, 'back'));
    await bridge.idle();
    assert.deepEqual(sent.slice(4), [[alice.id, '[CHATGPT]'], [alice.id, 'Answer from chatgpt']]);
  });
});

test('a limit without a reset time uses the default cooldown and omits the reset time from the warning', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const assistant = routerOf(store, [provider('chatgpt', calls, async () => { throw new UsageLimitError('chatgpt', null, 'limit'); }), provider('claude', calls)], time);
    const sent: string[] = [];
    const bridge = new Bridge(store, assistant, fakeChannel({ sendText: async (_id, text) => { sent.push(text); } }), () => {}, providerNames, () => time.now);
    bridge.arm();
    bridge.receive(incoming('m1', alice));
    bridge.receive(incoming('m2', bob));
    await bridge.idle();
    assert.equal(store.limitedUntil('chatgpt'), time.now + DEFAULT_COOLDOWN_MS);
    assert.equal(calls.length, 1);
    assert.deepEqual(sent, [
      '**ChatGPT** has reached its usage limit. Switch with `/model`.',
      '**ChatGPT** has reached its usage limit. Switch with `/model`.',
    ]);
  });
});

test('NotSent retries up to the configured limit then pauses the provider and sends a not-ready warning; accepted prompts are never resent', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const down = provider('chatgpt', calls, async () => { throw new NotSentError('composer missing'); });
    const assistant = routerOf(store, [down, provider('claude', calls)], time);
    const sent: string[] = [];
    const bridge = new Bridge(store, assistant, fakeChannel({ sendText: async (_id, text) => { sent.push(text); } }), () => {}, providerNames, () => time.now);
    bridge.arm();
    bridge.receive(incoming('m1'));
    await bridge.idle();
    assert.deepEqual(calls.map(call => call.provider), ['chatgpt', 'chatgpt'], '1 initial attempt + 1 retry');
    assert.equal(store.limitedUntil('chatgpt'), time.now + NOT_READY_COOLDOWN_MS);
    assert.deepEqual(sent, ['**ChatGPT** is not answering right now. Try again in a few minutes or switch with `/model`.']);
    assert.deepEqual(await store.pendingMessages(), []);

    // A second message while paused warns without calling the adapter.
    bridge.receive(incoming('m2'));
    await bridge.idle();
    assert.equal(calls.length, 2);
    assert.equal(sent.length, 2);

    // An accepted prompt that fails with UsageLimitError or NotSentError is never retried or resent.
    time.now += NOT_READY_COOLDOWN_MS + 1;
    const acceptedCalls: Call[] = [];
    const afterAccept = routerOf(store, [
      provider('chatgpt', acceptedCalls, async (_call, accepted) => { await accepted(); throw new UsageLimitError('chatgpt', null, 'limit mid-reply'); }),
      provider('claude', acceptedCalls),
    ], time);
    await assert.rejects(send(store, afterAccept, 'chatgpt', 'one'), UsageLimitError);
    assert.equal(acceptedCalls.length, 1);

    const notSentAfterAccept = routerOf(store, [
      provider('claude', acceptedCalls, async (_call, accepted) => { await accepted(); throw new NotSentError('late error'); }),
    ], time);
    await assert.rejects(send(store, notSentAfterAccept, 'claude', 'two'), NotSentError);
    assert.equal(acceptedCalls.length, 2);
  });
});

test('a chat that does not open warns only its own contact and does not pause the assistant for the others', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const assistant = routerOf(store, [provider('chatgpt', calls, async call => { if (call.text.includes('broken')) throw new ContactPageError('Saved conversation did not load.'); })], time);
    const sent: string[] = [];
    const bridge = new Bridge(store, assistant, fakeChannel({ sendText: async (_id, text) => { sent.push(text); } }), () => {}, providerNames, () => time.now);
    bridge.arm();
    bridge.receive(incoming('broken'));
    bridge.receive(incoming('fine', bob));
    await bridge.idle();
    assert.match(sent[0]!, /could not open your chat on \*\*ChatGPT\*\*/);
    assert.deepEqual(sent.slice(1), ['[CHATGPT]', 'Answer from chatgpt']);
    assert.equal(store.limitedUntil('chatgpt'), null);
    assert.equal(store.route(alice.id)?.enabled, true);
  });
});

test('switching with /model keeps the active conversation, hands off recent turns, and emits no label bubble on commands', async () => {
  await fixture(async (store, time, directory) => {
    const policy = createPolicyStore({ path: join(directory, POLICY_FILE) });
    await policy.start();
    const calls: Call[] = [];
    const sent: Array<[string, string]> = [];
    const channel = fakeChannel({
      contacts: () => [alice],
      sendReply: async (contactId, blocks) => {
        sent.push([contactId, replyText(blocks)]);
        return [`r-${sent.length}`];
      },
    });
    const assistant = routerOf(store, [provider('chatgpt', calls), provider('claude', calls)], time);
    const app = new Application({ configPath: join(directory, 'config.json'), ...providerNames }, store, channel, assistant, { policy, stop: () => policy.stop() });
    await app.resume();
    try {
      await app.receive(incoming('m1', alice, 'hello chatgpt'));
      await app.idle();
      assert.deepEqual(sent.slice(0, 2), [[alice.id, '[CHATGPT]'], [alice.id, 'Answer from chatgpt']]);

      await app.receive(incoming('m2', alice, '/model claude'));
      await app.idle();
      assert.deepEqual(sent.slice(2), [[alice.id, 'Now using **Claude**. Your next message goes to Claude.']]);
      assert.equal(store.providerOf(alice.id), 'claude');

      await app.receive(incoming('m3', alice, 'continue on claude'));
      await app.idle();
      assert.equal(calls.at(-1)?.provider, 'claude');
      assert.match(calls.at(-1)?.text ?? '', /Earlier conversation, continue from it.*hello chatgpt.*continue on claude/s);
      assert.deepEqual(sent.slice(3), [[alice.id, '[CLAUDE]'], [alice.id, 'Answer from claude']]);

      // Switching back resumes the saved ChatGPT conversation and hands off Claude's turns.
      await app.receive(incoming('m4', alice, '/model 1'));
      await app.receive(incoming('m5', alice, 'back to chatgpt'));
      await app.idle();
      assert.equal(calls.at(-1)?.provider, 'chatgpt');
      assert.equal(calls.at(-1)?.conversationRef, 'https://chatgpt.com/c/c1');
      assert.match(calls.at(-1)?.text ?? '', /continue on claude.*back to chatgpt/s);

      // Disabling Claude later falls back to the default (ChatGPT) for display and routing.
      await app.models.choose(alice.id, 'claude');
      assert.equal(buildState(app).contacts.find(c => c.id === alice.id)?.provider, 'claude');
      await app.setAssistantSettings({ providers: ['chatgpt'], retriesBeforeFallback: 1, options: {} });
      assert.equal(store.providerOf(alice.id), 'chatgpt');
      assert.equal(buildState(app).contacts.find(c => c.id === alice.id)?.provider, 'chatgpt');
    } finally {
      await app.close();
    }
  });
});

test('ProviderUnavailableError exposes provider, reason and resetAt directly from the router', async () => {
  await fixture(async (store, time) => {
    const calls: Call[] = [];
    const resetAt = time.now + 45 * minute;
    const assistant = routerOf(store, [provider('chatgpt', calls, async () => { throw new UsageLimitError('chatgpt', resetAt, 'limit'); })], time);
    const error = await send(store, assistant, 'chatgpt', 'hi').catch((reason: unknown) => reason);
    assert.ok(error instanceof ProviderUnavailableError);
    assert.equal(error.provider, 'chatgpt');
    assert.equal(error.reason, 'limit');
    assert.equal(error.resetAt, resetAt);
  });
});
