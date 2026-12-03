import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { createPolicyStore } from '../src/adapters/storage/policy-file.js';
import { createDirectorySaver } from '../src/adapters/whatsapp/autosave.js';
import { createConnection, createLinkState } from '../src/adapters/whatsapp/connection.js';
import { Directory } from '../src/adapters/whatsapp/directory.js';
import { createInbound } from '../src/adapters/whatsapp/inbound.js';
import { createDirectoryIngest } from '../src/adapters/whatsapp/ingestion.js';
import { createOutbound } from '../src/adapters/whatsapp/outbound.js';
import { Application } from '../src/core/application.js';
import type { Contact, IncomingMessage, MessagingAdapter } from '../src/core/contracts.js';
import { POLICY_FILE } from '../src/core/policy.js';
import { createMediaStore } from '../src/infrastructure/media.js';
import { fakeAssistant, fakeChannel, loadState, providerNames, replyText, withDirectory } from './support/core-fixtures.js';

const owner: Contact = { id: '84900000001@s.whatsapp.net', name: 'Owner' };
const alice: Contact = { id: '14155550101@s.whatsapp.net', name: 'Alice' };
const stranger: Contact = { id: '14155550199@s.whatsapp.net', name: 'Stranger' };

const incoming = (id: string, contact: Contact, text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  id, contact, text, attachments: [], acknowledge: async () => {}, ...extra,
});

test('owner commands work only from self-chat; unenabled self-chat does not forward plain text', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.enable(alice);
    const policy = createPolicyStore({ path: join(directory, POLICY_FILE) });
    await policy.start();

    const sent: Array<[string, string]> = [];
    const forwarded: string[] = [];
    const channel = fakeChannel({
      contacts: () => [alice],
      ownId: () => owner.id,
      sendReply: async (contactId, blocks) => {
        sent.push([contactId, replyText(blocks)]);
        return [`reply-${sent.length}`];
      },
    });
    const assistant = fakeAssistant({
      reply: async input => {
        forwarded.push(input.text);
        await input.onConversation('https://chatgpt.com/c/self-1');
        await input.onSubmitted();
        return { conversationRef: 'https://chatgpt.com/c/self-1', text: 'Assistant ok' };
      },
    });

    const app = new Application(
      { configPath: join(directory, 'config.json'), ...providerNames },
      store, channel, assistant,
      { policy, stop: () => policy.stop() },
    );
    await app.resume();

    try {
      // Disabled stranger is completely ignored (no reply, no forward, no pending).
      await app.receive(incoming('s1', stranger, '/status'));
      await app.receive(incoming('s2', stranger, '/help'));
      assert.equal(sent.length, 0);
      assert.equal(forwarded.length, 0);

      // Enabled contact trying an owner command gets "Not available to you." and policy is unchanged.
      await app.receive(incoming('a1', alice, '/policy Alice trusted', { fromMe: false }));
      assert.deepEqual(sent, [[alice.id, 'Not available to you.']]);
      assert.equal(policy.summary(alice.id).role, 'guest');
      assert.equal(forwarded.length, 0);

      // Even if someone passes fromMe: false with owner id, it is never treated as ownerChat.
      await app.receive(incoming('o-spoof', owner, '/status', { fromMe: false }));
      assert.equal(sent.length, 1);

      // Owner self-chat (not enabled as a route) accepts /policy + yes confirmation without forwarding plain text.
      await app.receive(incoming('o1', owner, '/policy Alice member', { fromMe: true }));
      assert.equal(sent.length, 2);
      assert.match(sent[1]?.[1] ?? '', /Reply yes to confirm/);
      await app.receive(incoming('o2', owner, 'yes', { fromMe: true }));
      assert.equal(sent.length, 3);
      assert.match(sent[2]?.[1] ?? '', /Alice is now member/);
      assert.equal(policy.summary(alice.id).role, 'member');

      // Plain text in unenabled self-chat is never forwarded to the assistant.
      await app.receive(incoming('o3', owner, 'note to self', { fromMe: true }));
      await app.idle();
      assert.deepEqual(forwarded, []);
      assert.deepEqual(await store.pendingMessages(), []);

      // When self-chat IS enabled as a route, plain text forwards while /status stays a command.
      await store.enable(owner);
      await app.receive(incoming('o4', owner, '/status', { fromMe: true }));
      assert.equal(sent.length, 4);
      assert.match(sent[3]?.[1] ?? '', /WhatsApp:/);
      assert.deepEqual(forwarded, []);

      await app.receive(incoming('o5', owner, 'hello from own chat', { fromMe: true }));
      await app.idle();
      assert.deepEqual(forwarded, ['hello from own chat']);
    } finally {
      await app.close();
    }
  }, 'warelay-int-owner-');
});

test('command replies never forward or enter pending, and commands serialize behind in-flight deliveries', async () => {
  await withDirectory(async directory => {
    const store = await loadState(directory);
    await store.enable(alice);
    const policy = createPolicyStore({ path: join(directory, POLICY_FILE) });
    await policy.start();
    await policy.setRole(alice.id, 'member');

    const sent: Array<[string, string]> = [];
    const assistantCalls: Array<{ text: string; ref: string | null }> = [];
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let seq = 0;

    const channel = fakeChannel({
      sendReply: async (contactId, blocks) => {
        sent.push([contactId, replyText(blocks)]);
        return [`r-${sent.length}`];
      },
    });
    const assistant = fakeAssistant({
      reply: async input => {
        assistantCalls.push({ text: input.text, ref: input.conversationRef });
        const ref = input.conversationRef ?? `https://chatgpt.com/c/conv-${++seq}`;
        await input.onConversation(ref);
        await input.onSubmitted();
        if (input.text === 'first question') {
          firstEntered.resolve();
          await releaseFirst.promise;
        }
        return { conversationRef: ref, text: `Reply to ${input.text}` };
      },
    });

    const app = new Application(
      { configPath: join(directory, 'config.json'), ...providerNames },
      store, channel, assistant,
      { policy, stop: () => policy.stop() },
    );
    await app.resume();

    try {
      const m1 = app.receive(incoming('m1', alice, 'first question'));
      await firstEntered.promise;

      // Send /new while m1 is mid-delivery, followed immediately by m2.
      const cmd = app.receive(incoming('c1', alice, '/new Second topic'));
      const m2 = app.receive(incoming('m2', alice, 'second question'));

      // Give microtasks a chance to run; /new must still be waiting on m1.
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(app.conversations.list(alice.id).length, 1);
      assert.equal(sent.length, 0);

      releaseFirst.resolve();
      await Promise.all([m1, cmd, m2]);
      await app.idle();

      // Command reply went out cleanly, was never forwarded, and nothing remains pending.
      assert.equal(assistantCalls.length, 2);
      assert.deepEqual(assistantCalls, [
        { text: 'first question', ref: null },
        { text: 'second question', ref: null },
      ]);
      assert.deepEqual(sent.map(([, text]) => text), [
        '[CHATGPT]',
        'Reply to first question',
        'Started chat 2 "Second topic". Send `/chats` to see all.',
        '[CHATGPT]',
        'Reply to second question',
      ]);
      assert.deepEqual(await store.pendingMessages(), []);
      const chats = app.conversations.list(alice.id);
      assert.equal(chats.length, 2);
      assert.equal(chats[1]?.title, 'Second topic');
      assert.equal(chats[1]?.active, true);
    } finally {
      await app.close();
    }
  }, 'warelay-int-serial-');
});

test('WhatsApp inbound quote-routing, rawText command matching, and self-chat echo suppression work end to end', async () => {
  await withDirectory(async directory => {
    const authDir = join(directory, 'whatsapp');
    const store = await loadState(directory);
    await store.enable(alice);
    const policy = createPolicyStore({ path: join(directory, POLICY_FILE) });
    await policy.start();
    await policy.setRole(alice.id, 'member');

    // Simulate paired creds.json with device suffix and LID.
    const ownerLid = '99887766@lid';
    await mkdir(authDir, { recursive: true });
    await writeFile(join(authDir, 'creds.json'), JSON.stringify({ me: { id: '84900000001:12@s.whatsapp.net', lid: ownerLid } }));

    const directoryStore = new Directory(authDir);
    const saver = createDirectorySaver(directoryStore, () => {}, undefined);
    const ingest = createDirectoryIngest(directoryStore, { onIdentity: () => {}, changed: saver.schedule });
    const link = createLinkState();
    let sendSeq = 0;
    const outboundMessages: Array<{ jid: string; text: string; id: string }> = [];
    const ev = new EventEmitter();

    let app: Application | undefined;
    const inbound = createInbound({
      directory: directoryStore,
      ingest,
      saver,
      link,
      logger: () => {},
      media: createMediaStore(join(directory, 'media')),
      onMessage: message => { void app?.receive(message); },
      now: () => 1_700_000_500,
      forwarding: {
        isEnabled: contactId => store.route(contactId)?.enabled === true,
        isDelivered: (contactId, messageId) => store.hasDelivery(contactId, messageId),
        isOwnReply: (contactId, messageId) => store.conversationOfReply(contactId, messageId) !== undefined,
      },
    });
    const sendReply = createOutbound({
      link,
      media: createMediaStore(join(directory, 'media')),
      logger: () => {},
      timing: { gapMs: 1, firstConnectWaitMs: 50, resumeConnectWaitMs: 50, pollMs: 5 },
      onSent: inbound.rememberSent,
    });
    // createConnection reads creds.json and populates link.ownId + owner LID mapping.
    const connection = createConnection({
      authDir, logger: () => {}, link, directory: directoryStore, ingest, saver,
      attachListeners: () => () => {}, drainInbound: inbound.drain,
      onStatus: () => {}, onQr: () => {},
    });
    assert.equal(link.ownId, owner.id);

    link.socket = {
      readMessages: async () => {},
      signalRepository: { lidMapping: { getPNForLID: async () => null } },
      sendMessage: async (jid: string, body: { text?: string }) => {
        const id = `wa-out-${++sendSeq}`;
        const text = body.text ?? '';
        outboundMessages.push({ jid, text, id });
        // Simulate Baileys emitOwnEvents echo back into inbound for self-chat replies!
        ev.emit('messages.upsert', {
          type: 'append',
          messages: [{ key: { id, remoteJid: jid, fromMe: true }, message: { conversation: text }, messageTimestamp: 1_700_000_501 } as WAMessage],
        });
        return { key: { id, remoteJid: jid, fromMe: true } };
      },
    } as unknown as WASocket;
    link.open = true;
    link.cutoffSeconds = 1_700_000_400;
    const detach = inbound.attach(ev as unknown as WASocket['ev']);

    const channel: MessagingAdapter = {
      start: async () => {},
      stop: async () => { detach(); await saver.flush(); },
      contacts: () => [alice],
      chats: () => [],
      identities: () => [],
      hasSavedSession: () => false,
      ownId: () => link.ownId,
      resolveContact: input => ({ id: input, name: input }),
      sendReply,
    };

    const assistantCalls: Array<{ text: string; ref: string | null }> = [];
    let convSeq = 0;
    const assistant = fakeAssistant({
      reply: async input => {
        assistantCalls.push({ text: input.text, ref: input.conversationRef });
        const ref = input.conversationRef ?? `https://chatgpt.com/c/q-${++convSeq}`;
        await input.onConversation(ref);
        await input.onSubmitted();
        return { conversationRef: ref, text: `Answer ${convSeq}` };
      },
    });

    app = new Application(
      { configPath: join(directory, 'config.json'), ...providerNames },
      store, channel, assistant,
      { policy, stop: () => policy.stop() },
    );
    await app.resume();

    try {
      // 1. Self-chat /help via owner's LID works and its /help-prefixed reply echo does NOT loop.
      ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'own-help', remoteJid: ownerLid, fromMe: true }, message: { conversation: '/help' }, messageTimestamp: 1_700_000_500 } as WAMessage],
      });
      await inbound.drain();
      await app.idle();
      assert.equal(outboundMessages.length, 1);
      assert.match(outboundMessages[0]?.text ?? "", /^\*Commands\*\n`\/help/);

      // 2. Alice starts chat #1 (label wa-out-2, body "Answer 1" wa-out-3), then switches to chat #2.
      ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'a-m1', remoteJid: alice.id, fromMe: false }, message: { conversation: 'first topic' }, messageTimestamp: 1_700_000_502, pushName: 'Alice' } as WAMessage],
      });
      await inbound.drain();
      await app.idle();
      const labelId1 = outboundMessages[1]?.id;
      const replyId1 = outboundMessages[2]?.id;
      assert.equal(outboundMessages[1]?.text, '[CHATGPT]');
      assert.equal(labelId1, 'wa-out-2');
      assert.equal(replyId1, 'wa-out-3');

      ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'a-new', remoteJid: alice.id, fromMe: false }, message: { conversation: '/new Second' }, messageTimestamp: 1_700_000_503 } as WAMessage],
      });
      await inbound.drain();
      await app.idle();
      assert.equal(app.conversations.list(alice.id).find(c => c.active)?.n, 2);

      // 3. Alice quotes labelId1 (from chat #1) with a follow-up question -> routes to chat #1 with quote prefix kept!
      ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'a-quote-q', remoteJid: alice.id, fromMe: false },
          message: {
            extendedTextMessage: {
              text: 'follow-up on topic 1',
              contextInfo: { stanzaId: labelId1, quotedMessage: { conversation: 'Answer 1' } },
            },
          },
          messageTimestamp: 1_700_000_504,
        } as WAMessage],
      });
      await inbound.drain();
      await app.idle();

      assert.equal(assistantCalls.length, 2);
      assert.equal(assistantCalls[1]?.ref, 'https://chatgpt.com/c/q-1');
      assert.match(assistantCalls[1]?.text ?? '', /^Replying to this earlier message:\n> Answer 1\n\nfollow-up on topic 1$/);

      // 4. Alice quotes replyId1 with "/chats" -> rawText strips quote prefix so command still runs without forwarding!
      ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: 'a-quote-cmd', remoteJid: alice.id, fromMe: false },
          message: {
            extendedTextMessage: {
              text: '/chats',
              contextInfo: { stanzaId: replyId1, quotedMessage: { conversation: 'Answer 1' } },
            },
          },
          messageTimestamp: 1_700_000_505,
        } as WAMessage],
      });
      await inbound.drain();
      await app.idle();

      assert.equal(assistantCalls.length, 2);
      assert.match(outboundMessages.at(-1)?.text ?? '', /\*\[1\]\* Untitled.*\*\[2\]\* Second \*\(active\)\*/s);
    } finally {
      await app.close();
    }
  }, 'warelay-int-inbound-');
});
