import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Application } from '../src/core/application.js';
import type { Assistant, MessagingAdapter } from '../src/core/contracts.js';
import type { RoutingState } from '../src/core/state.js';
import { fakeAssistant, fakeChannel, loadState, providerNames, saveConversation, withDirectory } from './support/core-fixtures.js';

const contact = { id: '14155551234@s.whatsapp.net', name: 'Saved contact' };
const channel = fakeChannel({ contacts: () => [contact], sendText: async () => { assert.fail('No message should be sent by application restoration'); } });
const assistant = fakeAssistant({ reply: async () => { throw new Error('No prompt should be submitted by application restoration'); } });
const metadataFor = (directory: string) => ({ configPath: join(directory, 'config.json'), ...providerNames });
const appOf = (directory: string, store: RoutingState, messaging: MessagingAdapter = channel, backend: Assistant = assistant): Application => new Application(metadataFor(directory), store, messaging, backend);

test('active sessions resume with their conversation, while a global pause survives subsequent restarts', async () => {
  await withDirectory(async directory => {
    const initial = await loadState(directory);
    await initial.enable(contact);
    await saveConversation(initial, contact.id, 'chatgpt', 'https://chatgpt.com/c/retained');
    await initial.setRunning(true);
    const restored = appOf(directory, await loadState(directory));
    await restored.restore();
    assert.equal(restored.snapshot().armed, true);
    assert.equal(restored.snapshot().routes[0]?.conversations[0]?.refs.chatgpt, 'https://chatgpt.com/c/retained');
    await restored.pause(); await restored.close();
    const paused = appOf(directory, await loadState(directory));
    await paused.restore();
    assert.equal(paused.snapshot().armed, false);
    assert.equal(paused.snapshot().routes[0]?.enabled, true);
    assert.equal(paused.snapshot().routes[0]?.conversations[0]?.refs.chatgpt, 'https://chatgpt.com/c/retained');
    await paused.close();
  }, 'warelay-app-');
});

test('configuration is rejected while a delivery is working and then leaves the route unchanged', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.enable(contact); await store.claim(`${contact.id}:busy`, contact.id);
    const app = appOf(directory, store);
    await assert.rejects(app.setProject(contact, `https://chatgpt.com/g/g-p-${'c'.repeat(32)}`), /delivered/);
    await assert.rejects(app.setConversationTtl(contact, 5), /delivered/);
    assert.equal(app.projectRef(app.snapshot().routes[0]), null);
    assert.equal(app.snapshot().routes[0]?.conversationTtlMinutes, 1440);
    await app.close();
  }, 'warelay-app-');
});

