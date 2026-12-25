import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatgptReferences } from '../src/adapters/chatgpt/references.js';
import { Application } from '../src/core/application.js';
import type { AssistantAdapter, IncomingMessage } from '../src/core/contracts.js';
import type { AdminPolicyPort } from '../src/core/admin.js';
import { RoutingState } from '../src/core/state.js';
import { fakeAssistant, fakeChannel, memoryPersistence } from './support/core-fixtures.js';

const alice = { id: '11111111111@s.whatsapp.net', name: 'Alice' };
const owner = '22222222222@s.whatsapp.net';
const conversation = 'https://chatgpt.com/c/convo';
const policy = { can: () => true, projectQuota: () => 5, projectCreationsPerHour: () => 5 } as unknown as AdminPolicyPort;
const incoming = (id: string, text = `Question ${id}`): IncomingMessage => ({ id, contact: alice, text, rawText: text, fromMe: false, attachments: [], acknowledge: async () => {} });

type Persistence = ReturnType<typeof memoryPersistence>;
type Reply = AssistantAdapter['reply'];
/** What a process killed at this instant leaves on disk. */
const crashed = (persistence: Persistence): Persistence => memoryPersistence(structuredClone(persistence.stored()));

/** One run of warelay over `persistence`; `onStop` runs while the channel is being stopped. */
async function boot(persistence: Persistence, reply: Reply, onStop: (app: Application) => void = () => {}) {
  const store = await RoutingState.load(persistence, { chatgpt: chatgptReferences });
  if (!store.route(alice.id)) await store.enable(alice);
  const toAlice: string[] = [];
  const toOwner: string[] = [];
  const channel = fakeChannel({
    ownId: () => owner,
    sendText: async (id, text) => { (id === owner ? toOwner : toAlice).push(text); },
    stop: async () => { onStop(app); },
  });
  const app: Application = new Application({ configPath: 'x', channelName: 'WhatsApp' }, store, channel, fakeAssistant({ reply }), { policy });
  await app.resume();
  return { app, store, toAlice, toOwner };
}

/** An assistant that records each prompt and answers once `gate` opens; `entered` resolves when the first prompt was submitted. */
function answering(gate: Promise<void> = Promise.resolve()) {
  const prompts: string[] = [];
  const entered = Promise.withResolvers<void>();
  const reply: Reply = async input => {
    prompts.push(input.text);
    await input.onSubmitting();
    await input.onConversation(conversation);
    await input.onSubmitted();
    entered.resolve();
    await gate;
    return { conversationRef: conversation, text: `Answer to ${input.text.split('\n').at(-1)}` };
  };
  return { prompts, entered: entered.promise, reply };
}
const settled = async (app: Application): Promise<void> => { await new Promise(resolve => setImmediate(resolve)); await app.idle(); };

test('quitting sends the reply that is in progress and answers waiting messages, and those handed over while closing, after the restart', async () => {
  const persistence = memoryPersistence();
  const gate = Promise.withResolvers<void>();
  const first = answering(gate.promise);
  const run = await boot(persistence, first.reply, app => { void app.receive(incoming('m3')); });
  void run.app.receive(incoming('m1'));
  await first.entered;
  void run.app.receive(incoming('m2'));
  const closing = run.app.close();
  gate.resolve();
  await closing;
  assert.deepEqual(run.toAlice, ['[CHATGPT]', 'Answer to Question m1']);
  assert.equal(first.prompts.length, 1);

  const second = answering();
  const next = await boot(persistence, second.reply);
  await settled(next.app);
  assert.equal(second.prompts.length, 1);
  assert.match(second.prompts[0]!, /Question m2\n\nQuestion m3$/);
  assert.equal(next.toAlice.length, 2);
  await next.app.close();
});

test('after a crash mid-answer the submitted message is not repeated, the contact is told once, and the waiting message is answered', async () => {
  const persistence = memoryPersistence();
  const gate = Promise.withResolvers<void>();
  const first = answering(gate.promise);
  const run = await boot(persistence, first.reply);
  void run.app.receive(incoming('m1'));
  await first.entered;
  void run.app.receive(incoming('m2'));
  await new Promise(resolve => setImmediate(resolve));

  const disk = crashed(persistence);
  gate.resolve();
  await run.app.close();
  const second = answering();
  const next = await boot(disk, second.reply);
  await settled(next.app);
  assert.equal(next.store.route(alice.id)?.enabled, true);
  assert.match(next.toAlice[0]!, /restarted while your last message/);
  assert.deepEqual(next.toAlice.slice(1), ['[CHATGPT]', 'Answer to Question m2']);
  assert.equal(second.prompts.length, 1);
  assert.equal(next.toOwner.length, 1);
  await next.app.close();

  const third = await boot(disk, answering().reply);
  await settled(third.app);
  assert.deepEqual(third.toAlice, []);
  await third.app.close();
});

test('after a crash before the assistant could receive it, the message is delivered again without bothering the contact', async () => {
  const persistence = memoryPersistence();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const run = await boot(persistence, async () => { entered.resolve(); await gate.promise; throw new Error('killed'); });
  void run.app.receive(incoming('m1'));
  await entered.promise;
  const disk = crashed(persistence);
  gate.resolve();
  await run.app.close();

  const second = answering();
  const next = await boot(disk, second.reply);
  await settled(next.app);
  assert.deepEqual(second.prompts, ['Question m1']);
  assert.deepEqual(next.toAlice, ['[CHATGPT]', 'Answer to Question m1']);
  await next.app.close();
});

test('messages of a contact an error paused wait, also across a restart, and are answered once it is enabled again', async () => {
  const persistence = memoryPersistence();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const run = await boot(persistence, async () => { entered.resolve(); await gate.promise; throw new Error('Element is disabled.'); });
  void run.app.receive(incoming('m1'));
  await entered.promise;
  void run.app.receive(incoming('m2'));
  gate.resolve();
  await settled(run.app);
  assert.equal(run.store.route(alice.id)?.enabled, false);
  assert.match(run.toOwner[0]!, /1 more message from Alice/);
  await run.app.receive(incoming('m3'));
  await run.app.close();

  const second = answering();
  const next = await boot(persistence, second.reply).catch(async () => undefined);
  assert.equal(next, undefined, 'nothing is enabled, so forwarding does not start');
  const store = await RoutingState.load(persistence, { chatgpt: chatgptReferences });
  assert.equal(store.pendingCount(alice.id), 2);
  await store.enable(alice);
  const enabled = await boot(persistence, second.reply);
  await settled(enabled.app);
  assert.deepEqual(second.prompts, ['Question m2\n\nQuestion m3']);
  await enabled.app.close();
});

test('pausing a contact on purpose drops its waiting messages, and a menu answer leaves nothing waiting', async () => {
  const persistence = memoryPersistence();
  const assistant = answering();
  const run = await boot(persistence, assistant.reply);
  await run.app.receive(incoming('c1', '/hlep'));
  await run.app.receive(incoming('c2', 'A'));
  assert.equal(run.store.pendingCount(alice.id), 0);
  assert.equal(assistant.prompts.length, 0);

  const gate = Promise.withResolvers<void>();
  const slow = answering(gate.promise);
  const other = await boot(memoryPersistence(), slow.reply);
  void other.app.receive(incoming('m1'));
  await slow.entered;
  void other.app.receive(incoming('m2'));
  await other.store.pause(alice.id);
  gate.resolve();
  await settled(other.app);
  assert.equal(other.store.pendingCount(alice.id), 0);
  assert.equal(slow.prompts.length, 1);
  await run.app.close(); await other.app.close();
});
