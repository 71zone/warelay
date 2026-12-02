import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readOrCreateOwnerToken } from '../src/interfaces/http/auth.js';
import { withDirectory } from './support/core-fixtures.js';

test('an existing token file is tightened to owner-only and never replaced when invalid', async () => {
  await withDirectory(async directory => {
    const path = join(directory, 'server-token');
    const token = 'A'.repeat(43);
    await writeFile(path, `${token}\n`, { mode: 0o644 });
    assert.equal(await readOrCreateOwnerToken(path), token);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const bad = join(directory, 'bad-token');
    await writeFile(bad, 'too short', { mode: 0o600 });
    await assert.rejects(readOrCreateOwnerToken(bad), /does not contain a valid token/);
    assert.equal(await readFile(bad, 'utf8'), 'too short');
    await mkdir(join(directory, 'dir-token'));
    await assert.rejects(readOrCreateOwnerToken(join(directory, 'dir-token')));
  }, 'warelay-token-');
});

