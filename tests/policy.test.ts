import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createPolicyStore, loadPolicy } from '../src/adapters/storage/policy-file.js';
import { editPolicy, parsePolicy } from '../src/core/policy.js';

const ALICE = '84900000001@s.whatsapp.net';
const BOB = '84900000002@s.whatsapp.net';

function document(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    defaults: { role: 'guest', projectQuota: 5, projectCreationsPerHour: 3 },
    roles: {
      guest: { allow: ['chat', 'media'] },
      member: { extends: 'guest', allow: ['conversation.new', 'conversation.list', 'conversation.switch'] },
      trusted: { extends: 'member', allow: ['project.list', 'project.create', 'project.switch', 'status'] },
    },
    contacts: {},
    ...overrides,
  }, null, 2);
}

function load(text: string) {
  const result = parsePolicy(text);
  assert.ok(result.ok, result.ok ? '' : result.reason);
  return result.value;
}

describe('policy', () => {
  it('extends roles and applies the default role to unknown contacts', () => {
    const policy = load(document({ contacts: { [ALICE]: { role: 'trusted' } } }));
    assert.ok(policy.can(ALICE, 'project.create'));
    assert.ok(policy.can(ALICE, 'chat'));
    assert.ok(!policy.can(BOB, 'conversation.new'));
    assert.ok(policy.can(BOB, 'media'));
    assert.equal(policy.summary(BOB).role, 'guest');
  });

  it('rejects cycles, unknown parents, unknown capabilities and unknown roles', () => {
    const cycle = parsePolicy(document({ roles: { guest: { extends: 'member', allow: ['chat'] }, member: { extends: 'guest', allow: [] } } }));
    assert.equal(cycle.ok, false);
    assert.equal(parsePolicy(document({ roles: { guest: { extends: 'ghost', allow: ['chat'] } } })).ok, false);
    assert.equal(parsePolicy(document({ roles: { guest: { allow: ['chat', 'fly'] } } })).ok, false);
    assert.equal(parsePolicy(document({ contacts: { [ALICE]: { role: 'ghost' } } })).ok, false);
    assert.equal(parsePolicy(document({ contacts: { [ALICE]: { allow: ['fly'] } } })).ok, false);
  });

  it('lets a contact deny beat the role and the contact allow', () => {
    const policy = load(document({ contacts: { [ALICE]: { role: 'trusted', allow: ['media'], deny: ['media', 'status'] } } }));
    assert.ok(!policy.can(ALICE, 'media'));
    assert.ok(!policy.can(ALICE, 'status'));
    assert.ok(policy.can(ALICE, 'project.list'));
  });

  it('never grants owner-only capabilities to a contact, whatever the file says', () => {
    const policy = load(document({
      roles: { guest: { allow: ['chat', 'admin'] }, trusted: { extends: 'guest', allow: ['project.manage'] } },
      defaults: { role: 'guest' },
      contacts: { [ALICE]: { role: 'trusted', allow: ['assistant.choose', 'admin', 'project.manage'] } },
    }));
    for (const capability of ['admin', 'project.manage', 'assistant.choose'] as const) {
      assert.equal(policy.can(ALICE, capability), false);
      assert.equal(policy.can(ALICE, capability, false), false);
      assert.equal(policy.can(BOB, capability), false);
      assert.equal(policy.can(ALICE, capability, true), true);
    }
    assert.ok(!policy.summary(ALICE).capabilities.includes('admin'));
    assert.ok(policy.roles().every(role => !role.capabilities.includes('admin')));
  });

  it('overrides the quota per contact and falls back to the defaults', () => {
    const policy = load(document({ contacts: { [ALICE]: { projectQuota: 8, projectCreationsPerHour: 1 } } }));
    assert.equal(policy.projectQuota(ALICE), 8);
    assert.equal(policy.projectCreationsPerHour(ALICE), 1);
    assert.equal(policy.projectQuota(BOB), 5);
    assert.equal(policy.projectCreationsPerHour(BOB), 3);
  });

  it('edits keep unknown fields and indentation, and refuse owner-only grants', () => {
    const text = JSON.stringify({ ...JSON.parse(document()), note: 'keep me', contacts: { [ALICE]: { role: 'member', label: 'Alice' } } }, null, 4) + '\n';
    const edited = editPolicy(text, { kind: 'capability', contact: ALICE, capability: 'status', allowed: true });
    assert.ok(edited.ok);
    const parsed = JSON.parse(edited.value);
    assert.equal(parsed.note, 'keep me');
    assert.equal(parsed.contacts[ALICE].label, 'Alice');
    assert.deepEqual(parsed.contacts[ALICE].allow, ['status']);
    assert.ok(edited.value.startsWith('{\n    "version"'));
    assert.equal(editPolicy(text, { kind: 'capability', contact: ALICE, capability: 'admin', allowed: true }).ok, false);
    assert.equal(editPolicy(text, { kind: 'role', contact: ALICE, role: 'ghost' }).ok, false);
    assert.equal(editPolicy(text, { kind: 'quota', contact: ALICE, quota: -1 }).ok, false);
  });
});

describe('policy file', () => {
  let directory: string;
  let path: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'policy-')); path = join(directory, 'policy.json'); });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('creates the default file on first run, readable only by the owner', async () => {
    const result = await loadPolicy(path);
    assert.ok(result.ok);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).defaults, { role: 'guest', projectQuota: 5, projectCreationsPerHour: 3 });
    assert.deepEqual(result.value.summary(BOB).capabilities, ['chat', 'media', 'model.choose']);
    assert.equal(result.value.projectQuota(BOB), 5);
  });

  it('keeps the previous policy when an edit is invalid and recovers when it is fixed', async () => {
    await writeFile(path, document({ contacts: { [ALICE]: { role: 'trusted' } } }));
    const store = createPolicyStore({ path });
    await store.start();
    try {
      assert.ok(store.can(ALICE, 'project.create'));
      await writeFile(path, document({ roles: { guest: { extends: 'guest', allow: ['chat'] } } }));
      await store.reload();
      assert.ok(store.can(ALICE, 'project.create'));
      assert.match(store.error() ?? '', /cycle/);
      await writeFile(path, '{ not json');
      await store.reload();
      assert.ok(store.can(ALICE, 'project.create'));
      assert.ok(store.error());
      await writeFile(path, document());
      await store.reload();
      assert.equal(store.error(), null);
      assert.ok(!store.can(ALICE, 'project.create'));
    } finally { store.stop(); }
  });

  it('grants nothing to contacts while the first file is invalid', async () => {
    await writeFile(path, '{ not json');
    const store = createPolicyStore({ path });
    await store.start();
    try {
      assert.ok(store.error());
      assert.equal(store.can(ALICE, 'chat'), false);
      assert.equal(store.can(ALICE, 'admin', true), true);
      assert.equal((await store.setRole(ALICE, 'trusted')).ok, false);
      assert.equal(await readFile(path, 'utf8'), '{ not json');
    } finally { store.stop(); }
  });

  it('writes owner edits to the file and applies them at once', async () => {
    const store = createPolicyStore({ path });
    await store.start();
    try {
      assert.ok((await store.setRole(ALICE, 'trusted')).ok);
      assert.ok((await store.setCapability(ALICE, 'media', false)).ok);
      assert.ok((await store.setQuota(ALICE, 9)).ok);
      assert.ok(store.can(ALICE, 'project.create'));
      assert.ok(!store.can(ALICE, 'media'));
      assert.equal(store.projectQuota(ALICE), 9);
      const onDisk = JSON.parse(await readFile(path, 'utf8'));
      assert.deepEqual(onDisk.contacts[ALICE], { role: 'trusted', deny: ['media'], projectQuota: 9 });
      assert.ok((await store.setCapability(ALICE, 'media', true)).ok);
      assert.equal(JSON.parse(await readFile(path, 'utf8')).contacts[ALICE].deny, undefined);
      assert.equal((await store.setCapability(ALICE, 'admin', true)).ok, false);
      assert.equal((await store.setRole(ALICE, 'ghost')).ok, false);
    } finally { store.stop(); }
  });

  it('reloads on its own when the file is edited', { timeout: 5000 }, async () => {
    const changed = Promise.withResolvers<void>();
    const store = createPolicyStore({ path, debounceMs: 20, onChange: error => { if (error === null && store.can(ALICE, 'project.create')) changed.resolve(); } });
    await store.start();
    try {
      assert.ok(!store.can(ALICE, 'project.create'));
      await writeFile(path, document({ contacts: { [ALICE]: { role: 'trusted' } } }));
      await changed.promise;
      assert.ok(store.can(ALICE, 'project.create'));
    } finally { store.stop(); }
  });
});
