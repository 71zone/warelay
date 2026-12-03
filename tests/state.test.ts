import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chatgptReferences } from '../src/adapters/chatgpt/references.js';
import { RoutingState, type PersistedState } from '../src/core/state.js';
import { aliasPair, loadState, memoryPersistence, minute, opaqueReferences, projectA, saveConversation, withDirectory } from './support/core-fixtures.js';

const contact = { id: aliasPair.canonical, name: 'Contact' };
const aliasContact = { id: aliasPair.alias, name: 'Contact' };
const other = { id: '22222222222@s.whatsapp.net', name: 'Other' };

test('merging verified identities retains the conversation and suppresses duplicate delivery across aliases and restart', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.enable(contact);
    await store.enable(aliasContact);
    await saveConversation(store, aliasPair.alias, 'chatgpt', 'https://chatgpt.com/c/retained');
    await store.claim(`${aliasPair.alias}:message-1`, aliasPair.alias);
    await store.linkIdentity(aliasPair);
    await store.finish(`${aliasPair.alias}:message-1`, aliasPair.alias, 'done');
    assert.deepEqual(store.routes().map(route => route.contactId), [aliasPair.canonical]);
    assert.equal(store.providerRefs(aliasPair.alias).chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
    assert.equal(store.route(aliasPair.canonical)?.enabled, true);
    const restored = await loadState(directory);
    assert.equal(restored.providerRefs(aliasPair.alias).chatgpt?.conversationRef, 'https://chatgpt.com/c/retained');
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
    await saveConversation(store, contact.id, 'chatgpt', 'https://chatgpt.com/c/first');
    clock += 9 * minute;
    await saveConversation(store, contact.id, 'chatgpt', 'https://chatgpt.com/c/first');
    assert.equal(store.route(contact.id)?.conversations[0]?.startedAt, 1_000_000);
    clock = 1_000_000 + 10 * minute - 1;
    const alive = await store.resolveConversation(contact.id, null);
    assert.deepEqual([alive?.conversation.n, alive?.conversation.refs], [1, { chatgpt: 'https://chatgpt.com/c/first' }]);
    clock = 1_000_000 + 10 * minute;
    const expired = await store.resolveConversation(contact.id, null);
    assert.deepEqual([expired?.conversation.n, expired?.conversation.refs], [2, {}]);
    assert.deepEqual(expired?.route.conversations.map(item => [item.n, item.state]), [[1, 'archived'], [2, 'active']]);
    const restored = await loadState(directory, () => clock);
    assert.equal(restored.providerRefs(contact.id).chatgpt?.conversationRef, null);
    await saveConversation(restored, contact.id, 'chatgpt', 'https://chatgpt.com/c/second');
    assert.equal(restored.route(contact.id)?.conversations[1]?.startedAt, clock);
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
    assert.deepEqual(migrated.route(contact.id)?.conversations.map(item => [item.n, item.state, item.startedAt, item.refs]), [[1, 'active', 70_000, { chatgpt: 'https://chatgpt.com/c/legacy' }]]);
    assert.deepEqual(migrated.route(other.id)?.conversations, []);
    assert.equal(await migrated.claim(`${contact.id}:old`, contact.id), false);
    assert.equal(await migrated.claim(`${aliasPair.alias}:older`, aliasPair.alias), false);
    const written = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as PersistedState;
    assert.equal(written.version, 4);
    assert.equal(written.running, true);
    assert.deepEqual(written.aliases, [aliasPair]);
    assert.deepEqual(written.deliveries.slice(0, 2), [{ key: `${contact.id}:old`, contactId: contact.id, status: 'done' }, { key: `${aliasPair.alias}:older`, contactId: aliasPair.alias, status: 'failed' }]);
    assert.equal(await readFile(join(directory, 'state.json.v1.bak'), 'utf8'), original);
    assert.equal(((await stat(join(directory, 'state.json.v1.bak'))).mode & 0o777), 0o600);
    const again = await loadState(directory, () => 90_000_000);
    assert.equal(again.route(contact.id)?.conversations[0]?.startedAt, 70_000);
    assert.equal(await readFile(join(directory, 'state.json.v1.bak'), 'utf8'), original);
  });
});

test('saved version 2 routes migrate to version 4: the old conversation and project become one conversation and one project on chatgpt, settings are the defaults', async () => {
  const persistence = memoryPersistence({ version: 2, running: true, aliases: [], routes: [
    { contactId: contact.id, name: 'Contact', enabled: true, error: null, projectRef: projectA, conversationRef: `${projectA}/c/chat-1`, conversationTtlMinutes: 60, conversationStartedAt: 42 },
  ], deliveries: [] });
  const store = await RoutingState.load(persistence, { chatgpt: chatgptReferences, claude: opaqueReferences }, () => 1);
  assert.deepEqual(store.projects().map(({ id: _id, ...project }) => project), [{ n: 1, name: 'Contact', owner: contact.id, retired: false, links: { chatgpt: projectA } }]);
  assert.deepEqual(store.route(contact.id)?.conversations.map(item => [item.n, item.state, item.startedAt, item.refs]), [[1, 'active', 42, { chatgpt: `${projectA}/c/chat-1` }]]);
  assert.deepEqual(store.providerRefs(contact.id), { chatgpt: { conversationRef: `${projectA}/c/chat-1`, projectRef: projectA }, claude: { conversationRef: null, projectRef: null } });
  assert.deepEqual(store.settings(), { providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} });
  assert.equal(store.limitedUntil('chatgpt'), null);
  await store.claim('k', contact.id);
  assert.equal(persistence.writes.at(-1)?.version, 4);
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

