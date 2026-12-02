import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AnyMessageContent, WASocket } from '@whiskeysockets/baileys';
import { NotSentError, type ReplyBlock } from '../src/core/contracts.js';
import { createMediaStore } from '../src/infrastructure/media.js';
import { createLinkState } from '../src/adapters/whatsapp/connection.js';
import { createOutbound } from '../src/adapters/whatsapp/outbound.js';

const PN = '14155551234@s.whatsapp.net';
const TIMING = { gapMs: 0, firstConnectWaitMs: 30, resumeConnectWaitMs: 30, pollMs: 5 };

function fakeSocket(onSend: (jid: string, content: AnyMessageContent) => Promise<void>): WASocket {
  return { sendMessage: async (jid: string, content: AnyMessageContent) => { await onSend(jid, content); return undefined; } } as unknown as WASocket;
}

async function withMedia(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'wa-outbound-'));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('offline before the first message throws NotSentError and sends nothing', async () => {
  await withMedia(async dir => {
    const link = createLinkState();
    const send = createOutbound({ link, media: createMediaStore(dir), logger: () => {}, timing: TIMING });
    await assert.rejects(send(PN, [{ type: 'markdown', text: 'hi' }]), error => error instanceof NotSentError && /not connected/.test(error.message));
  });
});


test('losing the connection mid-reply reports how many messages were delivered, never NotSentError', async () => {
  await withMedia(async dir => {
    const link = createLinkState();
    let count = 0;
    link.socket = fakeSocket(async () => { if (++count === 2) link.open = false; });
    link.open = true;
    const send = createOutbound({ link, media: createMediaStore(dir), logger: () => {}, timing: TIMING });
    const blocks: ReplyBlock[] = [{ type: 'markdown', text: 'a' }, { type: 'code', language: null, code: 'b' }, { type: 'code', language: null, code: 'c' }];
    await assert.rejects(send(PN, blocks), error => !(error instanceof NotSentError) && error instanceof Error && /2 of 3 messages were delivered/.test(error.message));
    assert.equal(count, 2);
  });
});

