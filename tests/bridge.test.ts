import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/core/bridge.js';
import { NotSentError, type Assistant, type IncomingMessage, type MessagingAdapter } from '../src/core/contracts.js';
import type { RoutingState } from '../src/core/state.js';
import { fakeAssistant, fakeChannel, loadState, providerNames, saveConversation, withDirectory } from './support/core-fixtures.js';

async function fixture(run: (store: RoutingState, directory: string) => Promise<void>, now?: () => number): Promise<void> {
  await withDirectory(async directory => { await run(await loadState(directory, now), directory); }, 'warelay-bridge-');
}
const bridgeOf = (store: RoutingState, assistant: Assistant, channel: MessagingAdapter, logger: (message: string) => void = () => {}): Bridge => new Bridge(store, assistant, channel, logger, providerNames);
const alice = { id: '11111111111@s.whatsapp.net', name: 'Alice' };
const bob = { id: '22222222222@s.whatsapp.net', name: 'Bob' };
const incoming = (id: string, contact = alice, acknowledge: () => Promise<void> = async () => {}): IncomingMessage => ({ id, contact, text: `Question ${id}`, attachments: [], acknowledge });

test('routes distinct contacts to persistent conversations and suppresses redelivery after restart', async () => {
  await fixture(async (store, directory) => {
    await store.enable(alice); await store.enable(bob);
    const calls: Array<string | null> = [];
    const replies: Array<[string, string]> = [];
    let conversation = 0;
    const assistant = fakeAssistant({ reply: async input => {
      calls.push(input.conversationRef);
      const ref = input.conversationRef || `https://chatgpt.com/c/convo-${++conversation}`;
      await input.onConversation(ref);
      await input.onSubmitted();
      return { conversationRef: ref, text: `Answer ${input.text}` };
    } });
    const channel = fakeChannel({ sendText: async (id, text) => { replies.push([id, text]); } });
    const bridge = bridgeOf(store, assistant, channel); bridge.arm();
    bridge.receive(incoming('a')); bridge.receive(incoming('b', bob)); bridge.receive(incoming('c')); bridge.receive(incoming('a'));
    await bridge.idle();
    assert.deepEqual(calls, [null, null, 'https://chatgpt.com/c/convo-1']);
    assert.deepEqual(replies, [
      [alice.id, '[CHATGPT]'], [alice.id, 'Answer Question a'],
      [bob.id, '[CHATGPT]'], [bob.id, 'Answer Question b'],
      [alice.id, '[CHATGPT]'], [alice.id, 'Answer Question c'],
    ]);
    const restarted = bridgeOf(await loadState(directory), assistant, channel); restarted.arm();
    restarted.receive(incoming('a')); await restarted.idle();
    assert.equal(calls.length, 3);
  });
});

test('a failure after the prompt was accepted never replays it, keeps the contact enabled and tells the contact once per message', async () => {
  await fixture(async store => {
    await store.enable(alice);
    let calls = 0;
    const assistant = fakeAssistant({ reply: async input => {
      calls++; await input.onConversation('https://chatgpt.com/c/retained'); await input.onSubmitted(); throw new Error('Response timed out after submission');
    } });
    const notices: string[] = [];
    const channel = fakeChannel({ sendText: async (_id, text) => { notices.push(text); } });
    const bridge = bridgeOf(store, assistant, channel); bridge.arm();
    bridge.receive(incoming('a')); bridge.receive(incoming('b')); await bridge.idle();
    assert.equal(calls, 2);
    assert.equal(store.route(alice.id)?.enabled, true);
    assert.equal(store.providerRefs(alice.id).chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
    assert.deepEqual(notices, Array(2).fill('ChatGPT did not return a reply: Response timed out after submission. Please ask again.'));
    bridge.receive(incoming('a')); await bridge.idle(); assert.equal(calls, 2);
    assert.equal(notices.length, 2);
  });
});

test('nothing is sent to the contact when the failure is a deliberate pause or when the message never reached the assistant', async () => {
  await fixture(async store => {
    await store.enable(alice); await store.enable(bob);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const assistant = fakeAssistant({ reply: async input => {
      if (input.text === 'Question rejected') throw new Error('Submission rejected');
      await input.onConversation('https://chatgpt.com/c/paused'); await input.onSubmitted();
      entered.resolve(); await release.promise;
      return { conversationRef: 'https://chatgpt.com/c/paused', text: 'Do not deliver' };
    } });
    const channel = fakeChannel({ sendText: async () => { assert.fail('Neither a pause nor a rejected submission may message the contact'); } });
    const bridge = bridgeOf(store, assistant, channel); bridge.arm();
    bridge.receive(incoming('paused')); await entered.promise;
    bridge.disarm(); release.resolve(); await bridge.idle();
    bridge.arm();
    bridge.receive(incoming('rejected', bob)); await bridge.idle();
    assert.equal(store.route(alice.id)?.enabled, true);
    assert.equal(store.route(bob.id)?.enabled, false);
  });
});

test('a delivery cut off without its message is never repeated, keeps the contact enabled, and conversations are not shared across contacts', async () => {
  await fixture(async (store, directory) => {
    await store.enable(alice); await store.enable(bob);
    await saveConversation(store, alice.id, 'chatgpt', 'https://chatgpt.com/c/unique');
    await assert.rejects(saveConversation(store, bob.id, 'chatgpt', 'https://chatgpt.com/c/unique'), /another contact/);
    await store.claim('interrupted', alice.id);
    const restored = await loadState(directory);
    assert.equal(restored.route(alice.id)?.enabled, true);
    assert.deepEqual(restored.interruptedDeliveries(), [{ key: 'interrupted', contactId: alice.id }]);
    assert.equal(await restored.claim('interrupted', alice.id), false);
  });
});

test('pause during generation prevents the pending reply', async () => {
  await fixture(async store => {
    await store.enable(alice);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const assistant = fakeAssistant({ reply: async input => {
      await input.onConversation('https://chatgpt.com/c/paused');
      await input.onSubmitted();
      entered.resolve();
      await release.promise;
      return { conversationRef: 'https://chatgpt.com/c/paused', text: 'Do not deliver' };
    } });
    const channel = fakeChannel({ sendText: async () => { assert.fail('Must not send after pause'); } });
    const bridge = bridgeOf(store, assistant, channel);
    bridge.arm(); bridge.receive(incoming('pause'));
    await entered.promise;
    bridge.disarm(); release.resolve();
    await bridge.idle();
    assert.equal(store.route(alice.id)?.enabled, true);
  });
});


test('a failed read receipt does not resend the prompt or prevent the completed reply', async () => {
  await fixture(async store => {
    await store.enable(alice);
    let submissions = 0;
    let receiptAttempts = 0;
    const replies: string[] = [];
    const logs: string[] = [];
    const assistant = fakeAssistant({ reply: async input => {
      submissions++;
      await input.onConversation('https://chatgpt.com/c/read-failure');
      await input.onSubmitted();
      return { conversationRef: 'https://chatgpt.com/c/read-failure', text: 'Answer' };
    } });
    const channel = fakeChannel({ sendText: async (_id, text) => { replies.push(text); } });
    const bridge = bridgeOf(store, assistant, channel, text => logs.push(text)); bridge.arm();
    bridge.receive(incoming('receipt-failure', alice, async () => { receiptAttempts++; throw new Error('Receipt connection failed'); })); await bridge.idle();
    assert.equal(submissions, 1);
    assert.equal(receiptAttempts, 1);
    assert.deepEqual(replies, ['[CHATGPT]', 'Answer']);
    assert.equal(store.route(alice.id)?.enabled, true);
    assert.ok(logs.includes('WhatsApp read receipt failed for Alice: Receipt connection failed'));
  });
});

test('a message is retried on its own while the provider provably has not received it', async () => {
  await fixture(async store => {
    await store.enable(alice);
    let attempts = 0, repairs = 0, sends = 0;
    const assistant = fakeAssistant({
      start: async () => { repairs++; },
      reply: async input => {
        attempts++;
        if (attempts < 3) throw new NotSentError('composer not found');
        await input.onConversation('https://chatgpt.com/c/retry'); await input.onSubmitted();
        return { conversationRef: 'https://chatgpt.com/c/retry', text: 'Hi' };
      },
    });
    const channel = fakeChannel({ sendText: async () => { if (++sends < 2) throw new NotSentError('offline'); } });
    await assistant.start(); repairs = 0;
    const bridge = bridgeOf(store, assistant, channel); bridge.arm();
    bridge.receive(incoming('retry')); await bridge.idle();
    assert.deepEqual({ attempts, repairs, sends }, { attempts: 3, repairs: 2, sends: 3 });
    assert.equal(store.route(alice.id)?.enabled, true);
  });
});

test('colon-containing contact ids and identical raw delivery keys for different contacts are both delivered once', async () => {
  await fixture(async (store, directory) => {
    const short = { id: 'chan', name: 'Short' };
    const long = { id: 'chan:a', name: 'Long' };
    await store.enable(short); await store.enable(long);
    const replies: Array<[string, string]> = [];
    let conversation = 0;
    const assistant = fakeAssistant({ reply: async input => {
      const ref = `https://chatgpt.com/c/colon-${++conversation}`;
      await input.onConversation(ref);
      await input.onSubmitted();
      return { conversationRef: ref, text: `Answer ${input.text}` };
    } });
    const channel = fakeChannel({ sendText: async (id, text) => { replies.push([id, text]); } });
    const bridge = bridgeOf(store, assistant, channel); bridge.arm();
    // Both messages produce the raw journal key "chan:a:1".
    const first: IncomingMessage = { id: 'a:1', contact: short, text: 'from short', attachments: [], acknowledge: async () => {} };
    const second: IncomingMessage = { id: '1', contact: long, text: 'from long', attachments: [], acknowledge: async () => {} };
    bridge.receive(first); bridge.receive(second); bridge.receive(first); bridge.receive(second);
    await bridge.idle();
    assert.deepEqual(replies, [
      ['chan', '[CHATGPT]'], ['chan', 'Answer from short'],
      ['chan:a', '[CHATGPT]'], ['chan:a', 'Answer from long'],
    ]);
    const restarted = bridgeOf(await loadState(directory), assistant, channel); restarted.arm();
    restarted.receive(first); restarted.receive(second); await restarted.idle();
    assert.equal(replies.length, 4);
  });
});

