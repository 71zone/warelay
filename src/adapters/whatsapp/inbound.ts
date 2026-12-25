import { downloadMediaMessage, isLidUser, isPnUser, jidNormalizedUser } from "@whiskeysockets/baileys";
import type { BaileysEventMap, WAMessage, WAMessageKey, WASocket } from "@whiskeysockets/baileys";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pino } from "pino";
import type { Attachment, Contact, IncomingMessage, Logger } from "../../core/contracts.js";
import { MAX_MEDIA_BYTES } from "../../infrastructure/media.js";
import type { MediaStore } from "../../infrastructure/media.js";
import type { DirectorySaver } from "./autosave.js";
import type { LinkState } from "./connection.js";
import type { Directory } from "./directory.js";
import type { DirectoryIngest } from "./ingestion.js";
import { describeError, extractImage, extractQuotedId, extractText, imageExtension, isOneToOneUserJid, messageSeconds, withQuote } from "./protocol.js";
import type { ImageContent } from "./protocol.js";
import { MAX_UNANSWERED_AGE_SECONDS, selectUnanswered } from "./unanswered.js";

/** Message IDs remembered to drop a message WhatsApp delivers twice; the delivery journal covers restarts. */
const MAX_REMEMBERED_IDS = 2000;
/** Download attempts per photo of a forwarded contact. */
const PHOTO_ATTEMPTS = 3;
/** How long one photo waits for WhatsApp to come back before its next attempt. Nothing else arrives in the meantime. */
const PHOTO_LINK_WAIT_MS = 10 * 60_000;

/** Why a photo was not forwarded. */
export type PhotoLoss = 'unavailable' | 'too-large';

export interface Inbound {
  /** Subscribes live message upserts; returns the detach function. */
  attach(ev: WASocket["ev"]): () => void;
  /** Resolves once every message already queued has been handled. */
  drain(): Promise<void>;
  /** Records a message id sent by warelay itself so self-chat echoes are ignored. */
  rememberSent(id: string): void;
}

/** What the inbound pipeline needs to know about forwarding, owned by the application. */
export interface Forwarding {
  /** True when messages of this contact are forwarded (an enabled route). */
  isEnabled: (contactId: string) => boolean;
  /** True when the delivery journal already holds `<contactId>:<messageId>`. */
  isDelivered: (contactId: string, messageId: string) => boolean;
  /** True when `messageId` is a reply previously sent by warelay for this contact. */
  isOwnReply?: (contactId: string, messageId: string) => boolean;
}

export interface InboundOptions {
  directory: Directory;
  ingest: DirectoryIngest;
  saver: DirectorySaver;
  link: LinkState;
  logger: Logger;
  media: MediaStore;
  onMessage: (message: IncomingMessage) => void;
  /** Which chats are forwarded; omitted, none is and only the link's cutoff decides. */
  forwarding?: Forwarding;
  /** Current Unix second; tests pin it. */
  now?: () => number;
  /** Fetches and decrypts the bytes of a media message; defaults to Baileys' download. */
  download?: (message: WAMessage) => Promise<Buffer>;
  /** Called when a photo of a forwarded contact is given up, so the contact can be told. */
  onPhotoLost?: (contact: Contact, reason: PhotoLoss) => void;
  /** Pause before a failed photo download is tried again; tests shorten it. */
  photoRetryMs?: number;
}

/**
 * Forwarding policy: `notify` and `append` upserts (WhatsApp delivers messages queued while this device was offline as `append`) from direct
 * contacts, with text or a photo and not authored by this account, reach `onMessage` once per message ID per process. Per chat and upsert batch:
 * for an enabled contact a message is accepted when it is under 24 hours old, whatever the link's cutoff says (the cutoff only keeps history of
 * other chats out); a message older than the newest one this account wrote in the chat in the same batch counts as answered and is dropped. The
 * messages of one chat that remain (at most 10, oldest first) go out as ONE prompt with quote prefixes kept and photos attached. Photos are
 * downloaded into the media store first; a failed download is repeated once the link is back, and a photo given up for good is not forwarded without
 * its image but reported through `onPhotoLost`.
 * Every direct message (including own and historical ones) still refreshes the chat directory.
 */
export function createInbound(options: InboundOptions): Inbound {
  const { directory, ingest, saver, link, logger, media, onMessage } = options;
  const forwarding: Forwarding = options.forwarding ?? { isEnabled: () => false, isDelivered: () => false };
  const now = options.now ?? ((): number => Math.floor(Date.now() / 1000));
  const baileysLogger = pino({ level: "warn" }, { write: text => logger(`WhatsApp: ${text.trim()}`) });
  // WhatsApp serves media over plain HTTPS, so a download works while the socket is reconnecting; only asking the sender's phone to upload again needs it.
  const download = options.download ?? ((message: WAMessage): Promise<Buffer> => downloadMediaMessage(message, "buffer", {}, {
    logger: baileysLogger,
    reuploadRequest: async expired => {
      if (!link.socket || !link.open) throw new Error("WhatsApp is not connected");
      return link.socket.updateMediaMessage(expired);
    },
  }));
  const photoRetryMs = options.photoRetryMs ?? 2000;
  /** Aborted by drain(), so a photo waiting for its next attempt makes it at once and then stops. */
  let closing = new AbortController();
  let queue: Promise<void> = Promise.resolve();
  const forwarded = new Set<string>();
  const sentByUs = new Set<string>();

  /** The WhatsApp content kinds of a message (for example `conversation` or `audioMessage`), never its text. */
  function kindOf(message: WAMessage): string { return Object.keys(message.message ?? {}).filter(key => key !== 'messageContextInfo').join(',') || 'empty'; }

  async function resolveIncomingJid(message: WAMessage): Promise<string | null> {
    const remote = message.key.remoteJid;
    if (!remote || !isOneToOneUserJid(remote)) return null;
    const normalized = jidNormalizedUser(remote);
    if (!isLidUser(normalized)) return ingest.canonicalJid(normalized);
    const alt = message.key.remoteJidAlt;
    if (alt && isPnUser(alt)) ingest.learnMapping(alt, normalized);
    if (!directory.mappings.has(normalized) && link.socket) {
      try {
        const pn = await link.socket.signalRepository.lidMapping.getPNForLID(normalized);
        if (pn) ingest.learnMapping(pn, normalized);
      } catch (error) {
        logger(`LID lookup failed for ${normalized}: ${describeError(error)}`);
      }
    }
    return ingest.canonicalJid(normalized);
  }

  /** Read receipt for the given messages; the Baileys keys never leave this closure. */
  function receiptFor(keys: (WAMessageKey & { id: string; remoteJid: string })[]): () => Promise<void> {
    const receiptKeys = keys.map(key => ({ ...key, fromMe: false }));
    return async () => {
      if (!link.socket || !link.open) throw new Error("WhatsApp is not connected");
      await link.socket.readMessages(receiptKeys);
    };
  }

  /** Prompt text (with the quote prefix), raw text (without quote prefix), quoted stanza id, and downloaded photos of one message; undefined when it must not be forwarded. */
  async function contentOf(message: WAMessage, id: string, contact: Contact): Promise<{ text: string; rawText: string; quotedReplyId?: string; attachments: Attachment[] } | undefined> {
    const quotedReplyId = extractQuotedId(message);
    const image = extractImage(message);
    if (image) {
      const attachments = await downloadPhoto(message, id, contact, image);
      return attachments && { text: withQuote(message, image.caption), rawText: image.caption, quotedReplyId, attachments };
    }
    const text = extractText(message);
    if (text === undefined) { logger(`Ignored a ${contact.name} message that has no text or photo (${kindOf(message)}); only text and photos are forwarded.`); return undefined; }
    return { text: withQuote(message, text), rawText: text, quotedReplyId, attachments: [] };
  }

  function rememberIn(set: Set<string>, id: string): void {
    set.add(id);
    if (set.size > MAX_REMEMBERED_IDS) set.delete(set.values().next().value ?? id);
  }
  function remember(id: string): void { rememberIn(forwarded, id); }
  function rememberSent(id: string): void { rememberIn(sentByUs, id); }

  /** Refreshes the chat directory from one direct message, whoever wrote it. */
  function recordChat(jid: string, message: WAMessage): void {
    const sentAt = messageSeconds(message);
    const existing = directory.chats.get(jid);
    if (!message.key.fromMe) ingest.upsertRecord(jid, { notify: message.pushName ?? undefined });
    directory.chats.set(jid, {
      jid, name: existing?.name ?? directory.records.get(jid)?.name ?? message.pushName ?? jid,
      lastMessageAt: sentAt ?? existing?.lastMessageAt ?? null,
      unread: existing?.unread ?? 0, archived: existing?.archived ?? false,
    });
    saver.schedule();
  }

  /**
   * Selects self-chat messages authored by the owner (`fromMe: true`) that warelay did not send itself.
   * Each message stays separate so commands in one batch never merge into a single prompt.
   */
  function selectSelfMessages(messages: readonly WAMessage[], contactId: string, since: number): WAMessage[] {
    const seen = new Set<string>();
    const picked: { message: WAMessage; sentAt: number }[] = [];
    for (const message of messages) {
      const { id, fromMe } = message.key;
      const sentAt = messageSeconds(message);
      if (!fromMe || !id || sentAt === undefined || sentAt < since || seen.has(id)) continue;
      if (sentByUs.has(id) || forwarded.has(id) || forwarding.isDelivered(contactId, id) || forwarding.isOwnReply?.(contactId, id)) continue;
      if (extractText(message) === undefined && extractImage(message) === undefined) continue;
      seen.add(id);
      picked.push({ message, sentAt });
    }
    picked.sort((a, b) => a.sentAt - b.sentAt);
    return picked.map(entry => entry.message);
  }

  /**
   * Hands the unanswered messages of ONE chat to `onMessage` as a single prompt (texts oldest first, photos attached, quote prefixes kept), so
   * one batch never costs more than one assistant turn per chat. The prompt takes the newest message's ID, which is what the delivery journal
   * records. Resolves with how many messages it combined. For the owner's self-chat, each fresh own message goes out on its own with `fromMe: true`.
   */
  async function forwardChat(jid: string, messages: WAMessage[]): Promise<number> {
    const contact = ingest.toContact(directory.records.get(jid) ?? { jid });
    // An enabled contact's message stays answerable for 24 hours whatever the link's cutoff says; the cutoff only holds back the history of other chats.
    const since = forwarding.isEnabled(contact.id) ? now() - MAX_UNANSWERED_AGE_SECONDS : link.cutoffSeconds;
    const isSelfChat = link.ownId !== null && jid === link.ownId;
    if (isSelfChat) {
      const picked = selectSelfMessages(messages, contact.id, since);
      let emitted = 0;
      for (const message of picked) {
        const { id } = message.key;
        if (!id) continue;
        const content = await contentOf(message, id, contact);
        if (!content) continue;
        remember(id);
        emitted++;
        onMessage({
          id, contact,
          text: content.text,
          rawText: content.rawText,
          quotedReplyId: content.quotedReplyId,
          fromMe: true,
          attachments: content.attachments,
          acknowledge: async () => {},
        });
      }
      return emitted;
    }
    const picked = selectUnanswered(messages, { since, isDelivered: id => forwarded.has(id) || forwarding.isDelivered(contact.id, id) });
    const parts: { id: string; key: WAMessageKey & { id: string; remoteJid: string }; text: string; rawText: string; quotedReplyId?: string; attachments: Attachment[] }[] = [];
    for (const message of picked) {
      const { id, remoteJid } = message.key;
      if (!id || !remoteJid) continue;
      const content = await contentOf(message, id, contact);
      if (content) parts.push({ id, key: { ...message.key, id, remoteJid }, ...content });
    }
    const newest = parts.at(-1);
    if (!newest) return 0;
    for (const part of parts) remember(part.id);
    onMessage({
      id: newest.id, contact,
      text: parts.map(part => part.text).filter(text => text.length > 0).join("\n\n"),
      rawText: parts.map(part => part.rawText).filter(text => text.length > 0).join("\n\n"),
      quotedReplyId: parts.map(part => part.quotedReplyId).filter((id): id is string => id !== undefined).at(-1),
      fromMe: false,
      attachments: parts.flatMap(part => part.attachments),
      acknowledge: receiptFor(parts.map(part => part.key)),
    });
    return parts.length;
  }

  /** Saves the photo under the media store; returns undefined (after logging why and reporting it) when it must not be forwarded. */
  async function downloadPhoto(message: WAMessage, id: string, contact: Contact, image: ImageContent): Promise<Attachment[] | undefined> {
    const enabled = forwarding.isEnabled(contact.id);
    const lost = (reason: PhotoLoss, detail: string): undefined => {
      logger(detail);
      if (enabled) options.onPhotoLost?.(contact, reason);
    };
    const oversized = (bytes: number): undefined => lost('too-large', `Skipped a photo from ${contact.name}: ${bytes} bytes exceeds the ${MAX_MEDIA_BYTES} byte limit.`);
    if (image.declaredBytes !== undefined && image.declaredBytes > MAX_MEDIA_BYTES) return oversized(image.declaredBytes);
    for (let attempt = 1; ; attempt++) {
      try {
        const bytes = await download(message);
        if (bytes.length > MAX_MEDIA_BYTES) return oversized(bytes.length);
        const fileName = `${id}.${imageExtension(image.mimeType)}`;
        const path = await media.allocate(fileName);
        await writeFile(path, bytes);
        return [{ kind: "image", path, fileName, mimeType: image.mimeType }];
      } catch (error) {
        if (!enabled || attempt >= PHOTO_ATTEMPTS || closing.signal.aborted) return lost('unavailable', `Could not download the photo from ${contact.name}: ${describeError(error)}`);
        logger(`Could not download the photo from ${contact.name} yet (${describeError(error)}); trying again.`);
        await waitForLink(photoRetryMs * attempt);
      }
    }
  }
  /** Waits `pauseMs`, then for as long as WhatsApp is disconnected; returns early when the pipeline is drained. */
  async function waitForLink(pauseMs: number): Promise<void> {
    const { signal } = closing;
    const until = Date.now() + PHOTO_LINK_WAIT_MS;
    do await sleep(pauseMs, undefined, { signal }).catch(() => undefined);
    while (!link.open && !signal.aborted && Date.now() < until);
  }

  function enqueue(messages: WAMessage[], backlog: boolean): void {
    const ordered = [...messages].sort((a, b) => (messageSeconds(a) ?? 0) - (messageSeconds(b) ?? 0));
    queue = queue.then(async () => {
      const chats = new Map<string, WAMessage[]>();
      for (const message of ordered) {
        try {
          const jid = await resolveIncomingJid(message);
          if (!jid) { if (!message.key.fromMe) logger(`Ignored a message from ${message.key.remoteJid ?? 'an unknown chat'}: not a one-to-one chat (${kindOf(message)}).`); continue; }
          recordChat(jid, message);
          chats.set(jid, [...chats.get(jid) ?? [], message]);
        } catch (error) {
          logger(`Failed to handle WhatsApp message ${message.key.id ?? "?"}: ${describeError(error)}`);
        }
      }
      let caughtUp = 0;
      for (const [jid, chat] of chats) {
        try {
          const combined = await forwardChat(jid, chat);
          if (backlog) caughtUp += combined;
        } catch (error) {
          logger(`Failed to forward the WhatsApp messages of ${jid}: ${describeError(error)}`);
        }
      }
      if (caughtUp > 0) logger(`Caught up: relayed ${caughtUp} message${caughtUp === 1 ? "" : "s"} sent while warelay was offline.`);
    });
  }

  return {
    attach(ev): () => void {
      if (closing.signal.aborted) closing = new AbortController();
      const onUpsert = (upsert: BaileysEventMap["messages.upsert"]): void => {
        if (upsert.type === "notify" && upsert.messages.length === 1) for (const message of upsert.messages) if (!message.key.fromMe) logger(`WhatsApp message from ${message.key.remoteJid ?? '?'} (${upsert.type}, ${kindOf(message)}).`);
        if (upsert.type === "append" || upsert.messages.length > 1) logger(`WhatsApp delivered ${upsert.messages.length} ${upsert.type === "append" ? "offline " : ""}message(s).`);
        enqueue(upsert.messages, upsert.type === "append");
      };
      ev.on("messages.upsert", onUpsert);
      return () => { ev.off("messages.upsert", onUpsert); };
    },
    async drain(): Promise<void> {
      closing.abort();
      await queue.catch(() => undefined);
    },
    rememberSent,
  };
}
