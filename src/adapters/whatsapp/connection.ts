import makeWASocket, { Browsers, DisconnectReason, fetchLatestWaWebVersion, jidNormalizedUser, useMultiFileAuthState } from "@whiskeysockets/baileys";
import type { AuthenticationCreds, BaileysEventMap, WASocket } from "@whiskeysockets/baileys";
import { readFileSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { pino } from "pino";
import type { Logger } from "../../core/contracts.js";
import type { DirectorySaver } from "./autosave.js";
import type { Directory } from "./directory.js";
import type { DirectoryIngest } from "./ingestion.js";
import { CATCH_UP_MARGIN_SECONDS, WATERMARK_INTERVAL_MS, catchUpCutoff, readWatermark, writeWatermark } from "./liveness.js";
import { describeError, disconnectStatusCode } from "./protocol.js";

/** Attempts allowed before the first pairing completes, so an unscanned QR does not loop forever. */
const MAX_PAIRING_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 30_000;
/** Another client took over, or WhatsApp refused this device: reconnecting cannot help. */
const FATAL_CODES = new Set<number>([DisconnectReason.connectionReplaced, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch]);

/** Live socket facts owned by the connection and read by the inbound pipeline and sender. */
export interface LinkState {
  socket: WASocket | null;
  open: boolean;
  /** First Unix second whose messages of chats that are not forwarded count as new; earlier ones are history. Enabled chats ignore it (see Inbound). See catchUpCutoff. */
  cutoffSeconds: number;
  /** Canonical JID of this WhatsApp account itself (the owner's own number), when paired. */
  ownId: string | null;
}

export function createLinkState(): LinkState {
  return { socket: null, open: false, cutoffSeconds: 0, ownId: null };
}

function readSavedMe(authDir: string): { id?: string; lid?: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(authDir, "creds.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("me" in parsed)) return undefined;
    const me = (parsed as { me?: unknown }).me;
    if (typeof me !== "object" || me === null) return undefined;
    const id = "id" in me && typeof me.id === "string" ? me.id : undefined;
    const lid = "lid" in me && typeof me.lid === "string" ? me.lid : undefined;
    return id ? { id, lid } : undefined;
  } catch {
    return undefined;
  }
}

export interface ConnectionOptions {
  authDir: string;
  logger: Logger;
  link: LinkState;
  directory: Directory;
  ingest: DirectoryIngest;
  saver: DirectorySaver;
  /** Attaches the directory and message listeners to a new socket; returns the detach function. */
  attachListeners: (ev: WASocket["ev"]) => () => void;
  /** Waits for in-flight inbound messages during stop. */
  drainInbound: () => Promise<void>;
  onStatus: (status: string) => void;
  onQr: ((qr: string) => void) | undefined;
  /** Messages sent before this Unix second are history even when warelay was offline; defaults to each start() time. A saved liveness watermark can only move the cutoff earlier. */
  notBeforeSeconds?: number;
}

export interface Connection {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Baileys socket lifecycle: connect, reconnect with capped backoff until stopped, QR/open notifications and logged-out cleanup. */
export function createConnection(options: ConnectionOptions): Connection {
  const { authDir, logger, link, directory, ingest, saver, onStatus } = options;
  const baileysLogger = pino({ level: "warn" }, { write: text => logger(`WhatsApp: ${text.trim()}`) });

  let detach: (() => void) | null = null;
  let started = false;
  let authCleanup: Promise<void> = Promise.resolve();
  let stopping = false;
  let finished = false;
  let everOpened = false;
  let attempts = 0;
  let paired = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let identityLookup: Promise<void> = Promise.resolve();
  let watermarkTimer: NodeJS.Timeout | null = null;
  let watermarkFailed = false;
  const pendingSaves = new Set<Promise<void>>();
  let ready: { resolve: () => void; reject: (error: Error) => void } | null = null;

  function recordOwnIdentity(me: { id?: string; lid?: string } | undefined): void {
    if (!me?.id) return;
    if (me.lid) ingest.learnMapping(me.id, me.lid);
    link.ownId = ingest.canonicalJid(jidNormalizedUser(me.id));
  }
  recordOwnIdentity(readSavedMe(authDir));

  function settleReady(error?: Error): void {
    const current = ready;
    ready = null;
    if (!current) return;
    if (error) current.reject(error);
    else current.resolve();
  }

  /** Records that the link is alive right now; a no-op while it is down so downtime is never counted as uptime. */
  function markAlive(): void {
    if (!link.open) return;
    try {
      writeWatermark(authDir, Math.floor(Date.now() / 1000));
      watermarkFailed = false;
    } catch (error) {
      if (!watermarkFailed) logger(`Could not save the WhatsApp liveness time (offline catch-up may miss messages): ${describeError(error)}`);
      watermarkFailed = true;
    }
  }

  function teardownSocket(): void {
    if (watermarkTimer) { clearInterval(watermarkTimer); watermarkTimer = null; }
    detach?.();
    detach = null;
    const old = link.socket;
    link.socket = null;
    link.open = false;
    if (old) {
      void old.end(undefined).catch((error: unknown) => {
        logger(`Error closing WhatsApp socket: ${describeError(error)}`);
      });
    }
  }

  function fail(error: Error): void {
    finished = true;
    teardownSocket();
    onStatus(`failed: ${error.message}`);
    settleReady(error);
  }

  function handleLoggedOut(): void {
    finished = true;
    link.ownId = null;
    teardownSocket();
    onStatus("logged-out");
    saver.cancel();
    // The stored credentials are dead; remove them so a later start() shows a fresh QR.
    authCleanup = Promise.allSettled([...pendingSaves, directory.idle()])
      .then(() => rm(authDir, { recursive: true, force: true }))
      .catch((rmError: unknown) => {
        logger(`Failed to clear stale WhatsApp auth in ${authDir}: ${describeError(rmError)}`);
      });
    directory.clear();
    const loggedOut = new Error("WhatsApp session was logged out; stored credentials cleared. Start again to log in with a new QR.");
    logger(loggedOut.message);
    settleReady(loggedOut);
  }

  function handleClose(error: unknown): void {
    if (stopping || finished) return;
    const code = disconnectStatusCode(error);
    if (code === DisconnectReason.loggedOut) {
      handleLoggedOut();
      return;
    }
    if (code !== undefined && FATAL_CODES.has(code)) {
      fail(new Error(`WhatsApp connection closed (${describeError(error)}, code ${code}); reconnecting cannot fix this. Log in again after resolving it.`));
      return;
    }
    // After the QR scan WhatsApp requires one immediate restart; it is not a failure.
    const immediate = code === DisconnectReason.restartRequired;
    if (!immediate) attempts += 1;
    // A paired device keeps retrying through network outages, sleep and VPN changes; only an unpaired QR flow gives up.
    if (!paired && attempts > MAX_PAIRING_ATTEMPTS) {
      fail(new Error(`WhatsApp connection lost (${describeError(error)}); gave up after ${MAX_PAIRING_ATTEMPTS} attempts before pairing completed.`));
      return;
    }
    const delay = immediate ? 0 : Math.min(1000 * 2 ** (attempts - 1), MAX_BACKOFF_MS);
    onStatus(`reconnecting (attempt ${attempts}, code ${code ?? "unknown"})`);
    logger(`WhatsApp disconnected (${describeError(error)}); reconnecting in ${delay}ms.`);
    teardownSocket();
    scheduleReconnect(delay);
  }

  function scheduleReconnect(delay: number): void {
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect().catch((connectError: unknown) => {
        if (stopping || finished) return;
        if (!paired) {
          fail(new Error(`WhatsApp reconnect failed: ${describeError(connectError)}`));
          return;
        }
        attempts += 1;
        logger(`WhatsApp reconnect failed (${describeError(connectError)}); retrying in ${MAX_BACKOFF_MS}ms.`);
        scheduleReconnect(MAX_BACKOFF_MS);
      });
    }, delay);
  }

  function handleOpen(current: WASocket): void {
    link.open = true;
    everOpened = true;
    recordOwnIdentity(current.user);
    markAlive();
    watermarkTimer ??= setInterval(markAlive, WATERMARK_INTERVAL_MS).unref();
    attempts = 0;
    onStatus("open");
    options.onQr?.("");
    identityLookup = ingest.resolveCachedAliases(current, () => current === link.socket && !stopping)
      .catch(error => logger(`Could not resolve cached contact aliases: ${describeError(error)}`));
    settleReady();
  }

  function subscribe(current: WASocket, saveCreds: () => Promise<void>): () => void {
    const ev = current.ev;

    const onCreds = (update: Partial<AuthenticationCreds>): void => {
      if (update.me) recordOwnIdentity(update.me);
      else if (current.user) recordOwnIdentity(current.user);
      const save = saveCreds()
        .catch((error: unknown) => {
          logger(`Failed to save WhatsApp credentials: ${describeError(error)}`);
        })
        .finally(() => {
          pendingSaves.delete(save);
        });
      pendingSaves.add(save);
    };

    const onConnection = (update: BaileysEventMap["connection.update"]): void => {
      if (current !== link.socket) return;
      if (update.qr) {
        onStatus("waiting-for-qr-scan");
        options.onQr?.(update.qr);
      }
      if (update.connection === "connecting") onStatus("connecting");
      if (update.connection === "open") handleOpen(current);
      if (update.connection === "close") {
        markAlive();
        link.open = false;
        handleClose(update.lastDisconnect?.error);
      }
    };

    ev.on("creds.update", onCreds);
    ev.on("connection.update", onConnection);
    const detachListeners = options.attachListeners(ev);
    return () => {
      ev.off("creds.update", onCreds);
      ev.off("connection.update", onConnection);
      detachListeners();
    };
  }

  async function connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    await chmod(authDir, 0o700);
    recordOwnIdentity(state.creds.me);
    // QR pairing leaves `registered` false; `me` is set once this device is linked.
    paired = Boolean(state.creds.me?.id) || everOpened;
    if (stopping || finished) return;
    // The version bundled with Baileys ages; WhatsApp answers an old one with 405 "Connection Failure" before any login. Ask WhatsApp Web for the current one and keep the bundled version only when that lookup fails.
    const latest = await fetchLatestWaWebVersion().catch(() => undefined);
    if (stopping || finished) return;
    const current = makeWASocket({
      ...(latest?.isLatest ? { version: latest.version } : {}),
      auth: state,
      logger: baileysLogger,
      browser: Browsers.macOS("Desktop"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined,
    });
    link.socket = current;
    detach = subscribe(current, saveCreds);
  }

  return {
    async start(): Promise<void> {
      if (started && !stopping && !finished) {
        throw new Error("WhatsApp adapter already running; call stop() before start()");
      }
      started = true;
      stopping = false;
      finished = false;
      everOpened = false;
      attempts = 0;
      await authCleanup;
      if (stopping) {
        throw new Error("WhatsApp adapter stopped before the connection opened");
      }
      const now = Math.floor(Date.now() / 1000);
      const watermark = readWatermark(authDir);
      link.cutoffSeconds = catchUpCutoff({ now, watermark, notBefore: options.notBeforeSeconds });
      if (watermark !== undefined && now - watermark > CATCH_UP_MARGIN_SECONDS) {
        const since = new Date(link.cutoffSeconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        logger(`Catching up on messages sent while warelay was offline since ${since}.`);
      }
      const { promise: opened, resolve, reject } = Promise.withResolvers<void>();
      ready = { resolve, reject };
      try {
        await connect();
      } catch (error) {
        const failure = new Error(`Failed to start WhatsApp: ${describeError(error)}`);
        finished = true;
        settleReady(failure);
        await opened.catch(() => undefined);
        throw failure;
      }
      await opened;
    },

    async stop(): Promise<void> {
      stopping = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      markAlive();
      teardownSocket();
      settleReady(new Error("WhatsApp adapter stopped before the connection opened"));
      await options.drainInbound();
      await identityLookup;
      await Promise.allSettled([...pendingSaves]);
      await saver.flush();
      if (everOpened) onStatus("stopped");
    },
  };
}
