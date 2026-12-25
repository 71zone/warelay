import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { IncomingMessage } from '../src/core/contracts.js';
import { createDirectorySaver } from '../src/adapters/whatsapp/autosave.js';
import { createLinkState } from '../src/adapters/whatsapp/connection.js';
import { Directory } from '../src/adapters/whatsapp/directory.js';
import { createInbound, type Inbound } from '../src/adapters/whatsapp/inbound.js';
import { createDirectoryIngest } from '../src/adapters/whatsapp/ingestion.js';
import { createMediaStore } from '../src/infrastructure/media.js';

const ENABLED = '14155551234@s.whatsapp.net';
const OTHER = '14155559999@s.whatsapp.net';
const photo = (jid: string): WAMessage => ({ key: { id: 'p1', remoteJid: jid, fromMe: false }, message: { imageMessage: { mimetype: 'image/jpeg', caption: 'look' } }, messageTimestamp: Math.floor(Date.now() / 1000) }) as WAMessage;

interface Run { received: IncomingMessage[]; lost: string[]; attempts: number; link: ReturnType<typeof createLinkState>; inbound: Inbound }

/** Sends one photo of `jid`; `download` gets the attempt number. The outcome is checked once the photo was forwarded or given up. */
async function receivePhoto(jid: string, download: (attempt: number, run: Run) => Promise<Buffer>, check: (run: Run) => void, retryMs = 5): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'wa-photo-'));
  try {
    const directory = new Directory(root);
    const saver = createDirectorySaver(directory, () => {}, undefined);
    const ingest = createDirectoryIngest(directory, { onIdentity: () => {}, changed: saver.schedule });
    const link = createLinkState();
    link.socket = {} as unknown as WASocket;
    link.open = true;
    const settled = Promise.withResolvers<void>();
    const inbound = createInbound({
      directory, ingest, saver, link, media: createMediaStore(join(root, 'media')), photoRetryMs: retryMs,
      logger: line => { if (line.startsWith('Could not download') && !line.includes('trying again')) settled.resolve(); },
      onMessage: message => { run.received.push(message); settled.resolve(); },
      onPhotoLost: (contact, reason) => { run.lost.push(`${contact.id} ${reason}`); },
      forwarding: { isEnabled: id => id === ENABLED, isDelivered: () => false },
      download: () => download(++run.attempts, run),
    });
    const run: Run = { received: [], lost: [], attempts: 0, link, inbound };
    const ev = new EventEmitter();
    inbound.attach(ev as unknown as WASocket['ev']);
    ev.emit('messages.upsert', { type: 'notify', messages: [photo(jid)] });
    await settled.promise;
    await inbound.drain();
    check(run);
    await saver.flush();
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('a photo whose download failed while WhatsApp was down is downloaded again once it is back', async () => {
  let checks = 0;
  await receivePhoto(ENABLED, async (attempt, { link }) => {
    if (attempt > 1) return Buffer.from('jpeg');
    // The link comes back the third time the retry looks at it.
    Object.defineProperty(link, 'open', { configurable: true, get: () => ++checks >= 3 });
    throw new Error('fetch failed');
  }, ({ received, lost, attempts }) => {
    assert.equal(received.length, 1);
    assert.equal(received[0]!.attachments.length, 1);
    assert.equal(received[0]!.text, 'look');
    assert.deepEqual(lost, []);
    assert.equal(attempts, 2);
    assert.equal(checks, 3);
  });
});

test('a photo that never downloads is reported once for a forwarded contact, and neither retried nor reported for anyone else', async () => {
  await receivePhoto(ENABLED, async () => { throw new Error('gone'); }, ({ received, lost, attempts }) => {
    assert.equal(received.length, 0);
    assert.deepEqual(lost, [`${ENABLED} unavailable`]);
    assert.equal(attempts, 3);
  });
  await receivePhoto(OTHER, async () => { throw new Error('gone'); }, ({ lost, attempts }) => {
    assert.deepEqual(lost, []);
    assert.equal(attempts, 1);
  });
});

test('stopping does not wait for the link: the photo gets one last attempt', async () => {
  await receivePhoto(ENABLED, async (attempt, { link, inbound }) => {
    if (attempt === 2) return Buffer.from('jpeg');
    link.open = false;
    setImmediate(() => void inbound.drain());
    throw new Error('fetch failed');
  }, ({ received, attempts }) => {
    assert.equal(received.length, 1);
    assert.equal(attempts, 2);
  }, 60_000);
});
