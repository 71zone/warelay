import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { join } from 'node:path';
import { Application } from '../src/core/application.js';
import type { Assistant, MessagingAdapter } from '../src/core/contracts.js';
import type { RoutingState } from '../src/core/state.js';
import { fakeAssistant, fakeChannel, loadState, providerNames, withDirectory } from './support/core-fixtures.js';

const contact = { id: '14155551234@s.whatsapp.net', name: 'Saved contact' };
const channel = fakeChannel({ contacts: () => [contact], sendText: async () => { assert.fail('No message should be sent by application restoration'); } });
const assistant = fakeAssistant({ reply: async () => { throw new Error('No prompt should be submitted by application restoration'); } });
const metadataFor = (directory: string) => ({ configPath: join(directory, 'config.json'), ...providerNames });
const appOf = (directory: string, store: RoutingState, messaging: MessagingAdapter = channel, backend: Assistant = assistant): Application => new Application(metadataFor(directory), store, messaging, backend);

test('active sessions resume with their conversation, while a global pause survives subsequent restarts', async () => {
  await withDirectory(async directory => {
    const initial = await loadState(directory);
    await initial.enable(contact);
    await initial.conversation(contact.id, 'chatgpt', 'https://chatgpt.com/c/retained');
    await initial.setRunning(true);
    const restored = appOf(directory, await loadState(directory));
    await restored.restore();
    assert.equal(restored.snapshot().armed, true);
    assert.equal(restored.snapshot().routes[0]?.refs.chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
    await restored.pause(); await restored.close();
    const paused = appOf(directory, await loadState(directory));
    await paused.restore();
    assert.equal(paused.snapshot().armed, false);
    assert.equal(paused.snapshot().routes[0]?.enabled, true);
    assert.equal(paused.snapshot().routes[0]?.refs.chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
    await paused.close();
  }, 'warelay-app-');
});

test('pausing while the assistant connects does not arm forwarding after the connection completes', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory); await store.enable(contact);
    const connecting = Promise.withResolvers<void>();
    const app = appOf(directory, store, channel, fakeAssistant({ start: () => connecting.promise }));
    const resume = app.resume();
    await app.pause(); connecting.resolve(); await resume;
    assert.equal(app.snapshot().armed, false);
    assert.equal((await loadState(directory)).isRunning(), false);
    await app.close();
  }, 'warelay-app-');
});


test('configuration is rejected while a delivery is working and then leaves the route unchanged', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.enable(contact); await store.claim(`${contact.id}:busy`, contact.id);
    const app = appOf(directory, store);
    await assert.rejects(app.setProject(contact, `https://chatgpt.com/g/g-p-${'c'.repeat(32)}`), /delivered/);
    await assert.rejects(app.setConversationTtl(contact, 5), /delivered/);
    assert.equal(app.snapshot().routes[0]?.refs.chatgpt?.projectRef, null);
    assert.equal(app.snapshot().routes[0]?.conversationTtlMinutes, 1440);
    await app.close();
  }, 'warelay-app-');
});

test('restore starts the channel only when the adapter reports a saved session, without any filesystem probe', async () => {
  for (const saved of [true, false]) {
    await withDirectory(async directory => {
      let starts = 0;
      const app = appOf(directory, await loadState(directory), fakeChannel({ hasSavedSession: () => saved, start: async () => { starts++; } }));
      await app.restore();
      await tick();
      assert.equal(starts, saved ? 1 : 0);
      assert.equal(app.snapshot().channelStatus, saved ? 'connecting' : 'disconnected');
      await app.close();
    }, 'warelay-app-');
  }
});


test('setContactEnabled is idempotent desired state and resumes forwarding only when it newly enables', async () => {
  await withDirectory(async directory => {
    let starts = 0;
    const app = appOf(directory, await loadState(directory), channel, fakeAssistant({ start: async () => { starts++; } }));
    await app.setContactEnabled(contact, false);
    assert.deepEqual(app.snapshot().routes, []);
    assert.equal(starts, 0);
    await app.setContactEnabled(contact, true);
    assert.equal(app.snapshot().routes[0]?.enabled, true);
    assert.equal(app.snapshot().armed, true);
    assert.equal(starts, 1);
    await app.pause();
    await app.setContactEnabled(contact, true);
    assert.equal(app.snapshot().armed, false, 'an already enabled contact must not silently resume global forwarding');
    assert.equal(starts, 1);
    await app.setContactEnabled(contact, false);
    await app.setContactEnabled(contact, false);
    assert.equal(app.snapshot().routes[0]?.enabled, false);
    assert.equal(app.snapshot().routes[0]?.error, null);
    await app.toggle(contact);
    assert.equal(app.snapshot().routes[0]?.enabled, true);
    assert.equal(app.snapshot().armed, true);
    await app.toggle(contact);
    assert.equal(app.snapshot().routes[0]?.enabled, false);
    await app.close();
  }, 'warelay-app-');
});

test('addContact resolves through the channel, enables the contact once, and rejects unusable input without a route', async () => {
  await withDirectory(async directory => {
    const resolved: string[] = [];
    const app = appOf(directory, await loadState(directory), fakeChannel({
      resolveContact: input => {
        resolved.push(input);
        if (input === 'bad') throw new Error('Enter a full international number.');
        return { id: '15555550123@s.whatsapp.net', name: '+15555550123' };
      },
    }));
    await assert.rejects(app.addContact('bad'), /international/);
    assert.deepEqual(app.snapshot().routes, []);
    const added = await app.addContact('+1 555 555 0123');
    assert.deepEqual(added, { id: '15555550123@s.whatsapp.net', name: '+15555550123' });
    assert.equal(app.snapshot().routes[0]?.enabled, true);
    await app.pause();
    await app.addContact('+1 555 555 0123');
    assert.equal(app.snapshot().armed, false);
    assert.equal(app.snapshot().routes.length, 1);
    assert.deepEqual(resolved, ['bad', '+1 555 555 0123', '+1 555 555 0123']);
    await app.close();
  }, 'warelay-app-');
});

