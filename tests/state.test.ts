import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chatgptReferences } from '../src/adapters/chatgpt/references.js';
import { createJsonStatePersistence } from '../src/adapters/storage/json-state.js';
import { RoutingState, type PersistedState } from '../src/core/state.js';
import { aliasPair, loadState, memoryPersistence, minute, opaqueReferences, projectA, projectB, withDirectory } from './support/core-fixtures.js';

const contact = { id: aliasPair.canonical, name: 'Contact' };
const aliasContact = { id: aliasPair.alias, name: 'Contact' };
const other = { id: '22222222222@s.whatsapp.net', name: 'Other' };

test('merging verified identities retains the conversation and suppresses duplicate delivery across aliases and restart', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.enable(contact);
    await store.enable(aliasContact);
    await store.conversation(aliasPair.alias, 'chatgpt', 'https://chatgpt.com/c/retained');
    await store.claim(`${aliasPair.alias}:message-1`, aliasPair.alias);
    await store.linkIdentity(aliasPair);
    await store.finish(`${aliasPair.alias}:message-1`, aliasPair.alias, 'done');
    assert.deepEqual(store.routes().map(route => route.contactId), [aliasPair.canonical]);
    assert.equal(store.route(aliasPair.alias)?.refs.chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
    assert.equal(store.route(aliasPair.canonical)?.enabled, true);
    const restored = await loadState(directory);
    assert.equal(restored.route(aliasPair.alias)?.refs.chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
    assert.equal(restored.route(aliasPair.canonical)?.enabled, true);
    assert.equal(await restored.claim(`${aliasPair.canonical}:message-1`, aliasPair.canonical), false);
    assert.equal(await restored.claim(`${aliasPair.alias}:message-1`, aliasPair.alias), false);
  });
});


test('a conversation lives for a fixed lifetime from its first saved reference and expires exactly at the boundary', async () => {
  await withDirectory(async directory => {
    let clock = 1_000_000;
    const store = await loadState(directory, () => clock);
    await store.setConversationTtl(contact, 10);
    await store.conversation(contact.id, 'chatgpt', 'https://chatgpt.com/c/first');
    clock += 9 * minute;
    await store.conversation(contact.id, 'chatgpt', 'https://chatgpt.com/c/first');
    assert.equal(store.route(contact.id)?.refs.chatgpt?.startedAt, 1_000_000);
    clock = 1_000_000 + 10 * minute - 1;
    assert.equal((await store.refreshConversation(contact.id))?.refs.chatgpt?.conversationRef, 'https://chatgpt.com/c/first');
    clock = 1_000_000 + 10 * minute;
    const expired = await store.refreshConversation(contact.id);
    assert.equal(expired?.refs.chatgpt?.conversationRef, null);
    assert.equal(expired?.refs.chatgpt?.startedAt, null);
    const restored = await loadState(directory, () => clock);
    assert.equal(restored.route(contact.id)?.refs.chatgpt?.conversationRef, null);
    assert.equal(restored.route(contact.id)?.refs.chatgpt?.startedAt, null);
    await restored.conversation(contact.id, 'chatgpt', 'https://chatgpt.com/c/second');
    assert.equal(restored.route(contact.id)?.refs.chatgpt?.startedAt, clock);
  });
});



test('legacy version 1 conversations migrate to version 2 with one baseline birth, unchanged ids and keys, and a preserved original', async () => {
  await withDirectory(async directory => {
    const legacy = { version: 1, running: true, aliases: [{ lid: aliasPair.alias, pn: aliasPair.canonical }], routes: [
      { jid: contact.id, name: 'Contact', enabled: true, conversationUrl: 'https://chatgpt.com/c/legacy', error: null },
      { jid: other.id, name: 'Other', enabled: false, conversationUrl: null, error: null },
    ], deliveries: [{ key: `${contact.id}:old`, jid: contact.id, status: 'done' }, { key: `${aliasPair.alias}:older`, jid: aliasPair.alias, status: 'failed' }] };
    const original = JSON.stringify(legacy);
    await writeFile(join(directory, 'state.json'), original);
    const migrated = await loadState(directory, () => 70_000);
    assert.deepEqual(migrated.route(contact.id), { contactId: contact.id, name: 'Contact', enabled: true, conversationTtlMinutes: 1440, error: null, refs: { chatgpt: { conversationRef: 'https://chatgpt.com/c/legacy', projectRef: null, startedAt: 70_000 } } });
    assert.deepEqual(migrated.route(other.id), { contactId: other.id, name: 'Other', enabled: false, conversationTtlMinutes: 1440, error: null, refs: { chatgpt: { conversationRef: null, projectRef: null, startedAt: null } } });
    assert.equal(await migrated.claim(`${contact.id}:old`, contact.id), false);
    assert.equal(await migrated.claim(`${aliasPair.alias}:older`, aliasPair.alias), false);
    const written = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as PersistedState;
    assert.equal(written.version, 3);
    assert.equal(written.running, true);
    assert.deepEqual(written.aliases, [aliasPair]);
    assert.deepEqual(written.deliveries.slice(0, 2), [{ key: `${contact.id}:old`, contactId: contact.id, status: 'done' }, { key: `${aliasPair.alias}:older`, contactId: aliasPair.alias, status: 'failed' }]);
    assert.equal(await readFile(join(directory, 'state.json.v1.bak'), 'utf8'), original);
    assert.equal(((await stat(join(directory, 'state.json.v1.bak'))).mode & 0o777), 0o600);
    const again = await loadState(directory, () => 90_000_000);
    assert.equal(again.route(contact.id)?.refs.chatgpt?.startedAt, 70_000);
    assert.equal(await readFile(join(directory, 'state.json.v1.bak'), 'utf8'), original);
  });
});

test('saved version 2 routes migrate to version 3: the old conversation and project become the chatgpt slot, other providers start empty, settings are the defaults', async () => {
  const persistence = memoryPersistence({ version: 2, running: true, aliases: [], routes: [
    { contactId: contact.id, name: 'Contact', enabled: true, error: null, projectRef: projectA, conversationRef: `${projectA}/c/chat-1`, conversationTtlMinutes: 60, conversationStartedAt: 42 },
  ], deliveries: [] });
  const store = await RoutingState.load(persistence, { chatgpt: chatgptReferences, claude: opaqueReferences }, () => 1);
  assert.deepEqual(store.route(contact.id), { contactId: contact.id, name: 'Contact', enabled: true, error: null, conversationTtlMinutes: 60, refs: {
    chatgpt: { conversationRef: `${projectA}/c/chat-1`, projectRef: projectA, startedAt: 42 },
    claude: { conversationRef: null, projectRef: null, startedAt: null },
  } });
  assert.deepEqual(store.settings(), { providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} });
  assert.equal(store.limitedUntil('chatgpt'), null);
  await store.claim('k', contact.id);
  assert.equal(persistence.writes.at(-1)?.version, 3);
});

test('legacy version 1 projects, lifetimes and interrupted deliveries migrate with their values intact', async () => {
  const persistence = memoryPersistence({ version: 1, running: false, aliases: [], routes: [
    { jid: contact.id, name: 'Contact', enabled: true, conversationUrl: `${projectA}-notes/c/chat-1?x=1`, error: null, projectUrl: `${projectA}-notes/project`, conversationTtlMinutes: null, conversationStartedAt: 42 },
    { jid: other.id, name: 'Other', enabled: true, conversationUrl: null, error: null, projectUrl: projectB, conversationTtlMinutes: 30, conversationStartedAt: null },
  ], deliveries: [{ key: `${other.id}:busy`, jid: other.id, status: 'working' }] });
  const store = await RoutingState.load(persistence, { chatgpt: chatgptReferences }, () => 1);
  assert.deepEqual(store.route(contact.id), { contactId: contact.id, name: 'Contact', enabled: true, conversationTtlMinutes: null, error: null, refs: { chatgpt: { conversationRef: `${projectA}/c/chat-1`, projectRef: projectA, startedAt: 42 } } });
  const quarantined = store.route(other.id);
  assert.equal(quarantined?.enabled, false);
  assert.match(quarantined?.error ?? '', /Interrupted delivery/);
  assert.equal(quarantined?.refs.chatgpt?.projectRef, projectB);
  assert.equal(quarantined?.conversationTtlMinutes, 30);
  assert.equal(await store.claim(`${other.id}:busy`, other.id), false);
  assert.equal(persistence.writes.length, 1);
  assert.equal(persistence.writes[0]?.version, 3);
  assert.equal(persistence.writes[0]?.deliveries[0]?.status, 'failed');
});

test('a rejected migration leaves the stored document untouched and writes nothing', async () => {
  const projectRoute = { jid: contact.id, name: 'Contact', enabled: false, error: null, projectUrl: projectA, conversationTtlMinutes: 1440, conversationStartedAt: 1 };
  const bad = [
    { version: 1, running: false, aliases: [], routes: [{ ...projectRoute, conversationUrl: 'https://chatgpt.com/c/standalone' }], deliveries: [] },
    { version: 1, running: false, aliases: [], routes: [{ ...projectRoute, conversationUrl: null }, { ...projectRoute, jid: other.id, conversationUrl: null }], deliveries: [] },
    { version: 1, running: false, aliases: [], routes: [{ ...projectRoute, conversationUrl: null, projectUrl: 'https://example.com/g/x' }], deliveries: [] },
    { version: 1, running: false, aliases: [{ lid: 'not-a-lid', pn: aliasPair.canonical }], routes: [], deliveries: [] },
    { version: 3, running: false, aliases: [], routes: [], deliveries: [] },
    { version: 2, running: false, aliases: [{ alias: 'a', canonical: 'b' }, { alias: 'b', canonical: 'c' }], routes: [], deliveries: [] },
    { version: 2, running: false, aliases: [], routes: [], deliveries: [{ key: 'k', contactId: '', status: 'done' }] },
  ];
  for (const document of bad) {
    const persistence = memoryPersistence(document);
    await assert.rejects(RoutingState.load(persistence, { chatgpt: chatgptReferences }), Error, JSON.stringify(document));
    assert.deepEqual(persistence.writes, []);
    assert.deepEqual(persistence.stored(), document);
  }
  await withDirectory(async directory => {
    const text = JSON.stringify(bad[0]);
    await writeFile(join(directory, 'state.json'), text);
    await assert.rejects(loadState(directory), /does not match its saved project/);
    assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), text);
    assert.deepEqual((await readdir(directory)).sort(), ['state.json']);
    await writeFile(join(directory, 'state.json'), '{ not json');
    await assert.rejects(loadState(directory), SyntaxError);
    assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), '{ not json');
  });
});



test('configuring an untouched contact creates a paused route and never enables forwarding', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.setProject(contact, 'chatgpt', projectA);
    await store.setConversationTtl(other, 30);
    for (const [id, project, ttl] of [[contact.id, projectA, 1440], [other.id, null, 30]] as const) {
      const route = store.route(id);
      assert.equal(route?.enabled, false);
      assert.equal(route?.error, null);
      assert.equal(route?.refs.chatgpt?.projectRef, project);
      assert.equal(route?.conversationTtlMinutes, ttl);
    }
    assert.equal(store.isRunning(), false);
    assert.deepEqual((await loadState(directory)).routes().map(route => route.enabled), [false, false]);
  });
});




test('loading rejects a saved conversation that does not belong to its saved project', async () => {
  await withDirectory(async directory => {
    const route = { jid: contact.id, name: 'Contact', enabled: false, error: null, projectUrl: projectA, conversationUrl: 'https://chatgpt.com/c/standalone', conversationTtlMinutes: 1440, conversationStartedAt: 1 };
    await writeFile(join(directory, 'state.json'), JSON.stringify({ version: 1, running: false, aliases: [], routes: [route], deliveries: [] }));
    await assert.rejects(loadState(directory), /does not match its saved project/);
    await writeFile(join(directory, 'state.json'), JSON.stringify({ version: 1, running: false, aliases: [], routes: [{ ...route, conversationUrl: null }, { ...route, jid: other.id, conversationUrl: null, projectUrl: `${projectA}-slug/project` }], deliveries: [] }));
    await assert.rejects(loadState(directory), /more than one contact/);
  });
});





test('state writes keep call order even when an earlier write is slow', async () => {
  const order: number[] = [];
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const persistence = {
    read: async () => undefined,
    write: async (state: PersistedState) => {
      const call = ++calls;
      if (call === 2) await release.promise;
      order.push(state.deliveries.length);
    },
  };
  const store = await RoutingState.load(persistence, { chatgpt: chatgptReferences });
  const first = store.claim('one', contact.id);
  const second = store.claim('two', contact.id);
  const third = store.claim('three', contact.id);
  release.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(order, [0, 1, 2, 3]);
});

test('JSON state persistence is private, atomic, serialized and reports absence as undefined', async () => {
  await withDirectory(async directory => {
    const persistence = createJsonStatePersistence(join(directory, 'nested', 'data'));
    assert.equal(await persistence.read(), undefined);
    const base: PersistedState = { version: 3, running: false, aliases: [], routes: [], deliveries: [], settings: { providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} }, limits: {}, turns: {}, pending: [] };
    const writes = Array.from({ length: 20 }, (_, index) => persistence.write({ ...base, deliveries: [{ key: String(index), contactId: 'x', status: 'done' }] }));
    await Promise.all(writes);
    const data = join(directory, 'nested', 'data');
    assert.deepEqual(await persistence.read(), { ...base, deliveries: [{ key: '19', contactId: 'x', status: 'done' }] });
    assert.equal((await stat(data)).mode & 0o777, 0o700);
    assert.equal((await stat(join(data, 'state.json'))).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(data), ['state.json']);
    await writeFile(join(data, 'state.json.tmp'), 'stale', { mode: 0o644 });
    await persistence.write(base);
    assert.equal((await stat(join(data, 'state.json'))).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(data), ['state.json']);
  });
});


test('the same raw delivery key for different contacts never collides, and finishing needs the owning contact', async () => {
  await withDirectory(async directory => {
    const shortOwner = { id: 'a', name: 'Short' };
    const longOwner = { id: 'a:b', name: 'Long' };
    const store = await loadState(directory);
    await store.enable(shortOwner); await store.enable(longOwner);
    assert.equal(await store.claim('a:b:c', shortOwner.id), true);
    assert.equal(await store.claim('a:b:c', longOwner.id), true);
    assert.equal(await store.claim('a:b:c', shortOwner.id), false);
    assert.equal(await store.claim('a:b:c', longOwner.id), false);
    await assert.rejects(store.finish('a:b:c', 'unrelated', 'done'), /Unknown delivery/);
    await store.finish('a:b:c', shortOwner.id, 'done');
    const stored = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as PersistedState;
    assert.deepEqual(stored.deliveries, [{ key: 'a:b:c', contactId: 'a', status: 'done' }, { key: 'a:b:c', contactId: 'a:b', status: 'working' }]);
    const restored = await loadState(directory);
    assert.equal(restored.route('a')?.enabled, true);
    assert.equal(restored.route('a:b')?.enabled, false);
    assert.match(restored.route('a:b')?.error ?? '', /Interrupted/);
    assert.equal(await restored.claim('a:b:c', shortOwner.id), false);
    assert.equal(await restored.claim('a:b:c', longOwner.id), false);
  });
});

test('merging aliases dedupes journal rows per contact and keeps the strongest status without touching unrelated keys', async () => {
  await withDirectory(async directory => {
    const alias = { alias: 'x:lid', canonical: 'x:pn' };
    const store = await loadState(directory);
    await store.claim('x:lid:m', alias.alias);
    await store.finish('x:lid:m', alias.alias, 'failed');
    await store.claim('x:pn:m', alias.canonical);
    await store.claim('legacy-key-without-owner', alias.alias);
    await store.linkIdentity(alias);
    const stored = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as PersistedState;
    assert.deepEqual(stored.deliveries, [
      { key: 'x:pn:m', contactId: 'x:pn', status: 'working' },
      { key: 'legacy-key-without-owner', contactId: 'x:pn', status: 'working' },
    ]);
  });
});
