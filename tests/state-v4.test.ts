import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConversationService } from '../src/core/conversations.js';
import type { Outcome, PolicyPort, WorkspaceProvisioner } from '../src/core/ports.js';
import { ProjectService } from '../src/core/projects.js';
import { RoutingState, type PersistedState } from '../src/core/state.js';
import { loadState, memoryPersistence, minute, opaqueReferences, projectA, withDirectory } from './support/core-fixtures.js';

const alice = { id: '11111111111@s.whatsapp.net', name: 'Alice' };
const bob = { id: '22222222222@s.whatsapp.net', name: 'Bob' };
const owner = '33333333333@s.whatsapp.net';
const references = { chatgpt: opaqueReferences, claude: opaqueReferences };

interface Fixture {
  state: RoutingState;
  conversations: ConversationService;
  projects: ProjectService;
  clock: { now: number };
  created: { provider: string; name: string }[];
  failing: Set<string>;
}

/** Real state over in-memory storage, a provisioner that fails for the providers in `failing`, and a policy with the given quota and rate. */
async function fixture(policy: { quota: number; perHour: number } = { quota: 5, perHour: 100 }): Promise<Fixture> {
  const clock = { now: 1_000_000 };
  const state = await RoutingState.load(memoryPersistence(), references, () => clock.now);
  await state.setSettings({ providers: ['chatgpt', 'claude'], retriesBeforeFallback: 2, options: {} });
  await state.enable(alice);
  await state.enable(bob);
  const created: Fixture['created'] = [];
  const failing = new Set<string>();
  const provisioner: WorkspaceProvisioner = {
    supports: () => true,
    async create(provider, name): Promise<Outcome<string>> {
      created.push({ provider, name });
      return failing.has(provider) ? { ok: false, reason: 'signed out' } : { ok: true, value: `ws:${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${created.length}` };
    },
  };
  const rules: PolicyPort = { can: () => true, projectQuota: () => policy.quota, projectCreationsPerHour: () => policy.perHour };
  return { state, conversations: new ConversationService(state), projects: new ProjectService(state, provisioner, rules, { ownerContact: owner, now: () => clock.now }), clock, created, failing };
}

const ok = <T>(outcome: Outcome<T>): T => {
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.reason);
  return outcome.value;
};
const refused = (outcome: Outcome<unknown>): string => {
  assert.equal(outcome.ok, false);
  return outcome.ok ? '' : outcome.reason;
};

test('a version 3 file migrates in memory: the route becomes one active conversation and one default project, and the old file is kept as a backup', async () => {
  await withDirectory(async directory => {
    const turn = { role: 'user', provider: 'chatgpt', text: 'hello', at: 5 };
    const v3 = {
      version: 3, running: true, aliases: [], deliveries: [], limits: {}, turns: { [alice.id]: [turn] },
      settings: { providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} },
      routes: [{
        contactId: alice.id, name: 'Alice', enabled: true, conversationTtlMinutes: 60, error: null,
        refs: { chatgpt: { conversationRef: `${projectA}/c/chat-1`, projectRef: projectA, startedAt: 42 } },
      }],
      pending: [{ contactId: alice.id, messageId: 'm1', text: 'hi', attachments: [], receivedAt: 1_000 }],
    };
    const original = JSON.stringify(v3);
    await writeFile(join(directory, 'state.json'), original);
    const state = await loadState(directory, () => 2_000);

    const [project] = state.projects();
    assert.deepEqual({ ...project, id: undefined }, { id: undefined, n: 1, name: 'Alice', owner: alice.id, retired: false, links: { chatgpt: projectA } });
    const route = state.route(alice.id);
    assert.equal(route?.defaultProjectId, project?.id);
    assert.deepEqual(route?.conversations.map(item => [item.n, item.state, item.startedAt, item.projectId === project?.id, item.refs]), [[1, 'active', 42, true, { chatgpt: `${projectA}/c/chat-1` }]]);
    assert.equal(route?.nextConversationNumber, 2);
    assert.deepEqual(state.turns(alice.id, route!.conversations[0]!.id).map(item => item.text), ['hello']);
    assert.deepEqual(state.providerRefs(alice.id), { chatgpt: { conversationRef: `${projectA}/c/chat-1`, projectRef: projectA } });
    assert.equal((await state.pendingMessages())[0]?.conversation, null);

    assert.equal(await readFile(join(directory, 'state.json.v3.bak'), 'utf8'), original);
    const written = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')) as PersistedState;
    assert.equal(written.version, 4);
    assert.equal('turns' in written, false);
    const again = await loadState(directory, () => 9_000_000);
    assert.deepEqual(again.route(alice.id), route);
    assert.deepEqual(again.projects(), state.projects());
  });
});

test('a version 3 route without a saved chat gets no conversation, and one with only a project gets the project and no conversation', async () => {
  const empty: { conversationRef: string | null; projectRef: string | null; startedAt: number | null } = { conversationRef: null, projectRef: null, startedAt: null };
  const route = (contact: { id: string; name: string }, slot: typeof empty) => ({ contactId: contact.id, name: contact.name, enabled: false, conversationTtlMinutes: null, error: null, refs: { chatgpt: slot } });
  const state = await RoutingState.load(memoryPersistence({
    version: 3, running: false, aliases: [], deliveries: [], limits: {}, turns: {}, settings: { providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} },
    routes: [route(alice, empty), route(bob, { ...empty, projectRef: 'ws:bob-space' })],
  }), references, () => 1);
  assert.deepEqual(state.route(alice.id)?.conversations, []);
  assert.equal(state.route(alice.id)?.defaultProjectId, null);
  assert.deepEqual(state.route(bob.id)?.conversations, []);
  assert.deepEqual(state.projects().map(item => [item.name, item.owner, item.links]), [['Bob', bob.id, { chatgpt: 'ws:bob-space' }]]);
  assert.equal(state.route(bob.id)?.defaultProjectId, state.projects()[0]?.id);
  const resolved = await state.resolveConversation(bob.id, null);
  assert.deepEqual([resolved?.conversation.n, resolved?.conversation.projectId], [1, state.projects()[0]?.id]);
});

test('conversation and project numbers are stable, per owner, and never reused, across archiving, retiring and a restart', async () => {
  const persistence = memoryPersistence();
  const state = await RoutingState.load(persistence, references, () => 1);
  await state.enable(alice); await state.enable(bob);
  const conversations = new ConversationService(state);
  const projects = new ProjectService(state, { supports: () => false, create: async () => ({ ok: false, reason: 'no' }) }, { can: () => true, projectQuota: () => 9, projectCreationsPerHour: () => 99 });

  ok(await conversations.create(alice.id, 'one'));
  ok(await conversations.create(alice.id, 'two'));
  ok(await conversations.archive(alice.id));
  ok(await conversations.create(alice.id));
  assert.deepEqual(conversations.list(alice.id).map(item => [item.n, item.active, item.archived]), [[1, false, true], [2, false, true], [3, true, false]]);
  assert.deepEqual(conversations.list(bob.id), []);
  assert.equal(ok(await conversations.create(bob.id)).n, 1);

  assert.equal(ok(await projects.create(alice.id, 'First')).n, 1);
  assert.equal(ok(await projects.create(alice.id, 'Second')).n, 2);
  ok(await projects.retire(alice.id, 2));
  assert.equal(ok(await projects.create(alice.id, 'Third')).n, 3);
  assert.equal(ok(await projects.create(bob.id, 'First')).n, 1);

  const restored = await RoutingState.load(persistence, references, () => 1);
  const later = new ConversationService(restored);
  assert.equal(ok(await later.create(alice.id)).n, 4);
  assert.deepEqual(new ProjectService(restored, { supports: () => false, create: async () => ({ ok: false, reason: 'no' }) }, { can: () => true, projectQuota: () => 9, projectCreationsPerHour: () => 99 }).list(alice.id).map(item => item.n), [1, 3]);
});

test('project names are unique per owner among active projects, reserved words and bare numbers are refused, and a workspace belongs to one project', async () => {
  const { projects, state } = await fixture();
  ok(await projects.create(alice.id, 'Thesis'));
  assert.match(refused(await projects.create(alice.id, '  thesis ')), /already a project named/);
  assert.equal(ok(await projects.create(bob.id, 'Thesis')).owner, bob.id);
  for (const word of ['new', 'None', 'RETIRE', 'unassign']) assert.match(refused(await projects.create(alice.id, word)), /command word/);
  assert.match(refused(await projects.create(alice.id, '12')), /number/);
  ok(await projects.retire(alice.id, 1));
  const reused = ok(await projects.create(alice.id, 'Thesis'));
  assert.equal(reused.n, 2);
  assert.match(refused(await projects.restore(alice.id, 1)), /already a project named/);
  assert.match(refused(await projects.rename(alice.id, 2, 'rename')), /command word/);

  ok(await projects.create(owner, 'Alpha'));
  ok(await projects.create(owner, 'Beta'));
  ok(await projects.link(1, 'chatgpt', 'ws:shared'));
  assert.match(refused(await projects.link(2, 'chatgpt', 'ws:SHARED')), /already belongs to another project/);
  assert.match(refused(await projects.link(1, 'chatgpt', 'https://example.com/x')), /Workspace reference/);
  assert.match(refused(await projects.assign(99, bob.id)), /no project 99/);
  assert.equal(state.projects().filter(item => item.links.chatgpt === 'ws:shared').length, 1);
});

test('the quota counts active projects and retiring frees a slot; the creation rate is a sliding hour', async () => {
  const quota = await fixture({ quota: 2, perHour: 100 });
  ok(await quota.projects.create(alice.id, 'A'));
  ok(await quota.projects.create(alice.id, 'B'));
  assert.match(refused(await quota.projects.create(alice.id, 'C')), /at most 2 active projects/);
  ok(await quota.projects.create(bob.id, 'A'));
  ok(await quota.projects.retire(alice.id, 1));
  ok(await quota.projects.create(alice.id, 'C'));
  assert.match(refused(await quota.projects.restore(alice.id, 1)), /at most 2/);
  assert.equal(ok(await quota.projects.create(alice.id, 'Owned for', bob.id)).owner, bob.id, 'the owner is not held to the contact quota');

  const rate = await fixture({ quota: 50, perHour: 2 });
  ok(await rate.projects.create(alice.id, 'A'));
  rate.clock.now += 10 * minute;
  ok(await rate.projects.create(alice.id, 'B'));
  rate.clock.now += 10 * minute;
  assert.match(refused(await rate.projects.create(alice.id, 'C')), /too fast.*40 minutes/);
  assert.equal(rate.state.projects().filter(item => item.owner === alice.id).length, 2);
  ok(await rate.projects.create(bob.id, 'A'));
  rate.clock.now += 50 * minute + 1;
  ok(await rate.projects.create(alice.id, 'C'));
});

test('a failed assistant leaves the project in place with that assistant missing, and retry creates only what is missing, once', async () => {
  const { projects, created, failing, state } = await fixture();
  failing.add('claude');
  const first = ok(await projects.create(alice.id, 'Thesis'));
  ok(await projects.use(alice.id, 1));
  assert.deepEqual([first.linked, first.missing], [['chatgpt'], ['claude']]);
  assert.deepEqual(created.map(item => item.provider), ['chatgpt', 'claude']);

  const stillFailing = ok(await projects.retry(alice.id, 1));
  assert.deepEqual([stillFailing.linked, stillFailing.missing], [['chatgpt'], ['claude']]);
  assert.deepEqual(created.map(item => item.provider), ['chatgpt', 'claude', 'claude']);

  failing.delete('claude');
  const fixed = ok(await projects.retry(alice.id));
  assert.deepEqual([fixed.linked.sort(), fixed.missing], [['chatgpt', 'claude'], []]);
  const links = { ...state.projects()[0]?.links };
  assert.deepEqual(created.map(item => item.provider), ['chatgpt', 'claude', 'claude', 'claude']);
  ok(await projects.retry(alice.id, 1));
  assert.equal(created.length, 4);
  assert.deepEqual(state.projects()[0]?.links, links);
});

test('retiring a project clears its default, keeps its conversations running, and touches no assistant; restoring brings it back', async () => {
  const { projects, conversations, state, created } = await fixture();
  ok(await projects.create(alice.id, 'Thesis'));
  const used = ok(await projects.use(alice.id, 1));
  assert.equal(used?.current, true);
  const opened = await state.resolveConversation(alice.id, null);
  await state.conversation(alice.id, opened!.conversation.id, 'chatgpt', 'ws:thesis-1/thread:abc');
  const before = created.length;

  const retired = ok(await projects.retire(alice.id, 1));
  assert.equal(retired.retired, true);
  assert.equal(projects.current(alice.id), null);
  assert.deepEqual(projects.list(alice.id), []);
  assert.match(refused(await projects.use(alice.id, 1)), /retired/);
  assert.equal(created.length, before);
  assert.deepEqual(state.providerRefs(alice.id).chatgpt, { conversationRef: 'ws:thesis-1/thread:abc', projectRef: 'ws:thesis-1' });
  assert.equal(conversations.list(alice.id)[0]?.projectName, 'Thesis');

  ok(await projects.restore(alice.id, 1));
  assert.deepEqual(projects.list(alice.id).map(item => [item.n, item.current, item.linked.length]), [[1, false, 2]]);
  assert.equal(ok(await projects.use(alice.id, null)), null);
  assert.equal(projects.current(alice.id), null);
});

test('a contact never resolves, switches, renames, retires or lists another contact\'s project; only the owner path reaches it', async () => {
  const { projects, conversations, state } = await fixture();
  ok(await projects.create(alice.id, 'Secret'));
  assert.deepEqual(projects.list(bob.id), []);
  for (const result of [await projects.use(bob.id, 1), await projects.rename(bob.id, 1, 'Mine'), await projects.retire(bob.id, 1), await projects.restore(bob.id, 1), await projects.retry(bob.id, 1)]) {
    assert.match(refused(result), /You have no project 1/);
  }
  assert.equal(state.projects()[0]?.owner, alice.id);
  assert.equal(state.projects()[0]?.name, 'Secret');

  ok(await projects.use(alice.id, 1));
  ok(await projects.assign(1, bob.id));
  assert.deepEqual([projects.list(alice.id).length, projects.current(alice.id)], [0, null]);
  assert.equal(conversations.list(alice.id).at(-1)?.projectName, null, 'a project that moved away is not named to its former holder');
  assert.deepEqual(projects.list(bob.id).map(item => [item.n, item.name, item.current]), [[1, 'Secret', true]]);
  assert.equal(ok(await projects.rename(alice.id, 1, 'Renamed', true)).name, 'Renamed');
  assert.deepEqual(ok(await projects.unassign(bob.id)), null);
  assert.equal(projects.current(bob.id), null);
  assert.equal(projects.list(bob.id).length, 1, 'unassigning keeps the ownership');
});

test('a quoted warelay reply routes back to its conversation, even when archived, and an archived conversation addressed on purpose still answers', async () => {
  const { state, conversations, clock } = await fixture();
  await state.setConversationTtl(alice, 10);
  const first = (await state.resolveConversation(alice.id, null))!.conversation;
  await state.conversation(alice.id, first.id, 'chatgpt', 'thread:one');
  await state.recordReplyIds(alice.id, first.id, ['wa-1', 'wa-2']);
  ok(await conversations.create(alice.id, 'Second'));
  assert.equal(conversations.fromReply(alice.id, 'wa-2')?.n, 1);
  assert.equal(conversations.fromReply(alice.id, 'unknown'), null);
  assert.equal(conversations.fromReply(bob.id, 'wa-2'), null);

  const target = state.conversationTarget(alice.id, 1);
  assert.equal(target, first.id);
  clock.now += 20 * minute;
  assert.equal((await state.resolveConversation(alice.id, target))?.conversation.n, 1, 'an archived conversation addressed on purpose is used as is');
  assert.equal((await state.resolveConversation(alice.id, null))?.conversation.n, 2);
});

test('per-contact provider persists in state, loads null from earlier v4 files, and falls back to default when disabled', async () => {
  await withDirectory(async directory => {
    const legacyV4 = {
      version: 4, running: false, aliases: [], deliveries: [],
      settings: { providers: ['chatgpt', 'claude'], retriesBeforeFallback: 2, options: {} },
      limits: {}, projects: [], projectCounters: {}, pending: [],
      routes: [{
        contactId: alice.id, name: 'Alice', enabled: true,
        conversationTtlMinutes: 1440, error: null, defaultProjectId: null,
        nextConversationNumber: 1, conversations: [],
      }],
    };
    await writeFile(join(directory, 'state.json'), JSON.stringify(legacyV4));
    const loaded = await RoutingState.load(
      (await import('../src/adapters/storage/json-state.js')).createJsonStatePersistence(directory),
      references,
    );
    assert.equal(loaded.route(alice.id)?.provider, null);
    assert.equal(loaded.providerOf(alice.id), 'chatgpt');

    await loaded.setProvider(alice.id, 'claude');
    assert.equal(loaded.route(alice.id)?.provider, 'claude');
    assert.equal(loaded.providerOf(alice.id), 'claude');
    await assert.rejects(loaded.setProvider(alice.id, 'gemini'), /Unknown assistant/);

    const reloaded = await RoutingState.load(
      (await import('../src/adapters/storage/json-state.js')).createJsonStatePersistence(directory),
      references,
    );
    assert.equal(reloaded.route(alice.id)?.provider, 'claude');
    assert.equal(reloaded.providerOf(alice.id), 'claude');

    // Disabling Claude later falls back to the first enabled provider without erasing the stored choice.
    await reloaded.setSettings({ providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} });
    assert.equal(reloaded.route(alice.id)?.provider, 'claude');
    assert.equal(reloaded.providerOf(alice.id), 'chatgpt');
    await assert.rejects(reloaded.setProvider(alice.id, 'claude'), /not enabled/);
  });
});
