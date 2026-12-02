import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/infrastructure/config.js';

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'wa-config-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('invalid saved config fails without replacing it or connecting to an external server', () => withDirectory(async directory => {
  const path = join(directory, 'config.json');
  const text = JSON.stringify({ browserMcpUrl: 'https://example.com/mcp', dataDir: 'account' });
  await writeFile(path, text);
  await assert.rejects(loadConfig(path), /Invalid configuration.*config.json/);
  assert.equal(await readFile(path, 'utf8'), text);
}));

test('endpoint credentials, unknown keys and unsafe server settings are rejected', () => withDirectory(async directory => {
  const path = join(directory, 'config.json');
  const base = { browserMcpUrl: 'http://127.0.0.1:9010/mcp', dataDir: 'account' };
  const bad: unknown[] = [
    { ...base, browserMcpUrl: 'http://user:secret@127.0.0.1:9010/mcp' },
    { ...base, browserMcpUrl: 'http://127.0.0.1.example.com/mcp' },
    { ...base, extra: true },
    { ...base, server: { port: 0 } },
    { ...base, server: { port: 70000 } },
    { ...base, server: { unknown: 1 } },
    { ...base, server: { publicOrigin: 'http://bridge.example.com' } },
    { ...base, server: { publicOrigin: 'https://bridge.example.com/app' } },
    { ...base, server: { publicOrigin: 'https://user@bridge.example.com' } },
    { ...base, server: { publicOrigin: 'not a url' } },
  ];
  for (const value of bad) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(loadConfig(path), /Invalid configuration/, JSON.stringify(value));
  }
  await writeFile(path, JSON.stringify({ ...base, server: { publicOrigin: 'http://localhost:8788' } }));
  assert.equal((await loadConfig(path)).server.publicOrigin, 'http://localhost:8788');
}));


