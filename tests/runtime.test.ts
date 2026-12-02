import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock } from '../src/infrastructure/lock.js';

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'wa-runtime-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

test('the process lock is exclusive, never auto-removed, and released once', () => withDirectory(async directory => {
  const release = await acquireLock(directory);
  await assert.rejects(acquireLock(directory), /Another bridge may be running.*bridge\.lock/);
  assert.equal(await exists(join(directory, 'bridge.lock')), true);
  await release();
  await release();
  const again = await acquireLock(directory);
  await again();
  assert.equal(await exists(join(directory, 'bridge.lock')), false);
}));

test('a lock left by a process that no longer exists is reclaimed', () => withDirectory(async directory => {
  await writeFile(join(directory, 'bridge.lock'), '2147483646');
  const release = await acquireLock(directory);
  assert.equal(await readFile(join(directory, 'bridge.lock'), 'utf8'), String(process.pid));
  await release();
}));

test('a lock whose owner is alive or unreadable is left for the operator', () => withDirectory(async directory => {
  for (const owner of [String(process.ppid), 'garbage']) {
    await writeFile(join(directory, 'bridge.lock'), owner);
    await assert.rejects(acquireLock(directory), /remove .*bridge\.lock/);
    assert.equal(await exists(join(directory, 'bridge.lock')), true);
  }
}));

