import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { ContactPageError, NotSentError, UsageLimitError, type AssistantAdapter, type AssistantReferencePolicy, type Attachment, type Logger, type Project, type ProviderId, type ReplyBlock } from '../../core/contracts.js';
import { lostContent } from '../../core/coverage.js';
import { parseResetAt, visibleNoticeScript } from '../../core/usage-limit.js';
import { parseLocalMcpEndpoint } from '../../infrastructure/loopback.js';
import type { MediaStore } from '../../infrastructure/media.js';
import { isExpiredSession } from './mcp.js';
import { resolveBlocks } from './assets.js';
import { attachmentsScript, probeScript, removeAttachmentScript, submitScript, uploadScript, type Scope } from './composer.js';
import { extraction } from './extraction.js';
import { showsPrompt } from './prompt.js';
import { createBrowserSession, type CatalogRun } from './session.js';

/** The page a prompt is meant for: a saved conversation, a project's new-chat landing, or (both null) the provider's new-conversation page. */
export interface Destination { conversationUrl: string | null; projectUrl: string | null }

/**
 * Everything that differs between assistant providers driven through BrowserOS: where their pages live, how to read and operate them, and how to list projects.
 * Typing, attaching and sending are the same for all of them (see composer.ts). The scripts are page-side source strings; the engine below owns the sequencing,
 * the retry and not-sent rules and the waiting.
 */
export interface AssistantDriver {
  id: ProviderId;
  /** Display name for log and error text. */
  name: string;
  /** The new-conversation page, also where the delivery tab starts. Read on every use, so it may follow settings that change at runtime (for example the signed-in account). */
  home(): string;
  references: AssistantReferencePolicy;
  /** Hostname of the provider's pages. */
  host: string;
  /** Pathname regex source a page must satisfy to count as `destination`, and its flags. */
  destinationPathPattern(destination: Destination): string;
  pathFlags?: string;
  isDestination(url: string, destination: Destination): boolean;
  /** True when `url` is a conversation page of any scope. */
  isConversationPage(url: string): boolean;
  /**
   * Page script reading the newest turn, or the turn of its argument (a user message id): see {@link inspection}. It runs every second while a reply generates.
   * `limit` is the text of a usage-limit notice the page shows, null otherwise.
   */
  inspectionScript: string;
  /** Page script (async) that scrolls the conversation until the newest turn, or the turn of its argument, is mounted, and returns `{ found }`. */
  revealScript: string;
  /** Page script converting the reply of the newest turn, or of its argument, into an {@link extraction}. */
  extractionScript: string;
  /** Selectors of the attachment tiles in the composer, best first; pictures in the composer are counted when none matches. */
  attachmentTiles: readonly string[];
  /** Optional: why a page that is not the destination is the wrong one (another account, signed out), as the user-readable reason a prompt was not sent; null when there is nothing more specific to say. */
  misplaced?(url: string): string | null;
  /** Optional page script returning who is signed in (an email address) or null, logged once per change before a prompt is sent. Best effort: a failing script never stops a message. */
  identityScript?: string;
  /** Reads the complete project catalog through the scratch tab `pageId` (see BrowserSession.readCatalog). */
  readProjects(run: CatalogRun, pageId: number, warn: Logger, signal: AbortSignal): Promise<Project[]>;
}

/** `prompt` is the text of the turn's user message as the page shows it, null when there is none. */
const inspection = z.object({ url: z.string(), userId: z.string().nullable(), prompt: z.string().nullable(), assistantId: z.string().nullable(), text: z.string(), complete: z.boolean(), busy: z.boolean(), error: z.string().nullable(), limit: z.string().nullable(), media: z.boolean() });
const composerState = z.object({ tiles: z.number(), uploading: z.number(), failed: z.boolean(), error: z.string().nullable() });
const submission = z.discriminatedUnion('sent', [z.object({ sent: z.literal(true), url: z.string().nullable() }), z.object({ sent: z.literal(false), reason: z.string() })]);
const revealState = z.object({ found: z.boolean() });
/** A submitted prompt is abandoned only after the provider shows no progress (not generating, text unchanged, or unreachable) for this long. */
const IDLE_LIMIT_MS = 5 * 60_000;
/** Absolute ceiling on one reply, however much progress it shows. */
const MAX_WAIT_MS = 60 * 60_000;
/** The provider must finish uploading the attachments of one prompt within this long, or the prompt is not sent. */
const UPLOAD_LIMIT_MS = 3 * 60_000;
const UPLOAD_POLL_MS = 500;
/** After a new chat's first prompt, the tab may show some other conversation this long (a page still changing) before the reply is given up. */
const FOREIGN_PAGE_LIMIT_MS = 5000;
/** The page check gives a saved chat this long to show its newest exchange. */
const CHECK_READ_LIMIT_MS = 20_000;

/**
 * An assistant provider through BrowserOS Neo. A conversation or project reference is the provider's canonical URL, so refs map to the pages the tab visits
 * without translation. One delivery tab lives in one app-owned tab group; project listing uses its own MCP client and scratch tab and never touches delivery state.
 */
export function createBrowserAssistant(driver: AssistantDriver, options: { endpoint: string; logger: Logger; media: MediaStore }): AssistantAdapter {
  const { name } = driver;
  const browser = createBrowserSession({ endpoint: parseLocalMcpEndpoint(options.endpoint), logger: options.logger, name, home: driver.home });
  let working = false;
  let lastRevealFailure = '';
  let lastIdentity: string | null = null;

  async function inspect(targetUserId: string | null = null): Promise<z.infer<typeof inspection>> {
    return inspection.parse(await browser.evaluate(driver.inspectionScript, targetUserId));
  }
  async function composerAttachments(): Promise<z.infer<typeof composerState>> {
    return composerState.parse(await browser.evaluate(attachmentsScript(driver.attachmentTiles)));
  }
  /** Puts `files` in the composer and waits until the provider has finished uploading every one. Nothing is submitted, so any failure here leaves the prompt unsent. */
  async function attach(files: Attachment[], scope: Scope): Promise<void> {
    const pageId = browser.pageId;
    if (pageId === null) throw new Error(`${name} tab is not open.`);
    try {
      // Claude keeps a draft with its files across page loads, so what an earlier attempt staged has to be taken out again.
      for (let tries = 0; tries < 10 && await browser.evaluate(removeAttachmentScript) === true; tries++) await setTimeout(UPLOAD_POLL_MS);
      if ((await composerAttachments()).tiles > 0) throw new Error(`The ${name} composer already holds attachments from an earlier attempt; no prompt submitted.`);
      const { problem } = z.object({ problem: z.string().nullable() }).parse(await browser.run(uploadScript(pageId, scope, files.map(file => file.path)), undefined, files));
      if (problem) throw new Error(`${name} did not take the attachment because ${problem}. Its page may have changed. Nothing was sent.`);
      const deadline = Date.now() + UPLOAD_LIMIT_MS;
      let steady = 0;
      for (;;) {
        const state = await composerAttachments();
        steady = state.tiles === files.length && state.uploading === 0 ? steady + 1 : 0;
        if (steady >= 2) return;
        if (state.failed) throw new Error(`${name} could not upload ${files.length === 1 ? 'the attachment' : 'the attachments'}${state.error ? `: ${state.error}` : ''}. No prompt submitted.`);
        if (Date.now() >= deadline) throw new Error(`${name} did not finish uploading ${files.length === 1 ? 'the attachment' : 'the attachments'} (${state.tiles} of ${files.length} present, ${state.uploading} still uploading)${state.error ? `: ${state.error}` : ''}. No prompt submitted.`);
        await setTimeout(UPLOAD_POLL_MS);
      }
    } catch (error) {
      // A failed attempt can leave half-uploaded tiles in the composer, so the next attempt must start from a freshly loaded page.
      browser.currentUrl = null;
      throw error;
    }
  }
  /**
   * Scrolls the conversation to its end so the provider mounts the newest turn, or the turn of `targetUserId`. Providers drop turns that are far from the
   * viewport, including a finished reply in a tab that sits at the top of a long conversation. Best effort: the next inspection reports a real failure.
   */
  async function reveal(targetUserId: string | null): Promise<boolean> {
    if (browser.pageId === null) return false;
    try { return revealState.parse(await browser.evaluate(driver.revealScript, targetUserId)).found; }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== lastRevealFailure) options.logger(`Could not scroll ${name} to its newest message (${reason}).`);
      lastRevealFailure = reason;
      return false;
    }
  }
  /** Display-ordered blocks of the completed reply; any failure to read its structure falls back to the plain text so a finished reply is never lost. */
  async function readBlocks(text: string, targetUserId: string): Promise<ReplyBlock[]> {
    const plain: ReplyBlock[] = text.trim() ? [{ type: 'markdown', text }] : [];
    const pageId = browser.pageId;
    if (pageId === null) return plain;
    try {
      await reveal(targetUserId);
      const value = await browser.evaluate(driver.extractionScript, targetUserId);
      const blocks = await resolveBlocks(extraction.parse(value), { run: browser.run, pageId, media: options.media, logger: options.logger, provider: name });
      if (blocks.length === 0) return plain;
      if (lostContent(blocks, text)) {
        options.logger(`${name}'s reply lost content when its structure was read; delivering its plain text.`);
        return [...plain, ...blocks.filter(block => block.type === 'attachment')];
      }
      return blocks;
    } catch (error) {
      options.logger(`Could not read the structure of ${name}'s reply (${error instanceof Error ? error.message : String(error)}); delivering its plain text.`);
      return plain;
    }
  }
  async function announceIdentity(): Promise<void> {
    if (!driver.identityScript) return;
    try {
      const identity = z.string().nullable().parse(await browser.evaluate(driver.identityScript));
      if (identity && identity !== lastIdentity) options.logger(`${name} is signed in as ${identity}.`);
      lastIdentity = identity;
    } catch { /* best effort */ }
  }
  const limited = (limit: string): UsageLimitError => new UsageLimitError(driver.id, parseResetAt(limit, Date.now()), `${name}: ${limit}`);

  return {
    id: driver.id,
    references: driver.references,
    async start(): Promise<void> {
      await browser.start(() => working);
      if (!working && browser.pageId !== null) await announceIdentity();
    },
    stop: () => browser.stop(),
    listProjects(signal?: AbortSignal): Promise<Project[]> { return browser.readCatalog((run, pageId, catalogSignal) => driver.readProjects(run, pageId, options.logger, catalogSignal), signal); },
    check(conversationRef, signal) {
      return browser.inScratchTab(async (run, pageId) => {
        const { problem } = z.object({ problem: z.string().nullable() }).parse(await run(probeScript(pageId), signal));
        if (problem || conversationRef === null) return problem;
        const read = (script: string): Promise<unknown> => run(`return (await browser.page(${pageId}).evaluateInPage(${script},null)).value;`, signal);
        await run(`await browser.page(${pageId}).goto(${JSON.stringify(conversationRef)});return true;`, signal);
        const deadline = Date.now() + CHECK_READ_LIMIT_MS;
        for (;;) {
          await setTimeout(1000, undefined, { signal });
          await read(driver.revealScript);
          const seen = inspection.parse(await read(driver.inspectionScript));
          if (seen.userId && seen.assistantId && (seen.busy || (seen.complete && (seen.text.trim() || seen.media)))) return null;
          if (Date.now() < deadline) continue;
          // A chat that was deleted or moved says nothing about the page itself.
          return driver.isDestination(seen.url, { conversationUrl: conversationRef, projectUrl: null }) ? 'the messages of a saved chat could not be read' : null;
        }
      }, signal);
    },
    async reply(input): Promise<{ conversationRef: string; text: string; blocks?: ReplyBlock[] }> {
      if (working) throw new Error('Browser adapter is already processing a message.');
      working = true;
      let submitted = false;
      let acknowledged = false;
      let submittedUserId: string | null = null;
      let saved: string | null = null;
      try {
        if (!browser.connected) throw new Error('Connect BrowserOS first.');
        const projectUrl = input.projectRef === null ? null : driver.references.normalizeProject(input.projectRef);
        const conversationUrl = input.conversationRef === null ? null : driver.references.normalizeConversation(input.conversationRef, projectUrl);
        const destination: Destination = { conversationUrl, projectUrl };
        const pathPattern = driver.destinationPathPattern(destination);
        const target = conversationUrl ?? projectUrl ?? driver.home();
        saved = conversationUrl;
        const failure = conversationUrl
          ? 'Saved conversation did not load. Restore access rather than creating a replacement.'
          : projectUrl ? `The assigned ${name} project did not load (missing, renamed away, or redirected). No prompt submitted.` : `${name} did not open a new conversation page. No prompt submitted.`;
        const remember = async (url: string): Promise<void> => {
          if (!driver.isConversationPage(url)) return;
          let conversation: string;
          try { conversation = driver.references.normalizeConversation(url, projectUrl); }
          catch { throw new Error(`${name} opened a conversation outside the assigned scope.`); }
          if (saved && conversation !== saved) throw new Error(`${name} switched conversations unexpectedly.`);
          if (!saved) { await input.onConversation(conversation); saved = conversation; }
          browser.currentUrl = conversation;
        };
        let attempting = false;
        const submit = async () => {
          attempting = false;
          await browser.ping();
          let navigated = false;
          if (browser.pageId === null) { await browser.openPage(target); navigated = true; }
          else if (!conversationUrl || browser.currentUrl !== target) { await browser.navigate(target); navigated = true; }
          // A freshly loaded long conversation starts at its top, where the newest turn is not mounted: bring it into view so the first read sees the real latest turn.
          for (let tries = 0; conversationUrl && !await reveal(null) && tries < 5; tries++) await setTimeout(500);
          let before = await inspect();
          if (!navigated && !driver.isDestination(before.url, destination)) { await browser.navigate(target); before = await inspect(); }
          if (!driver.isDestination(before.url, destination)) {
            const misplaced = driver.misplaced?.(before.url);
            if (misplaced) throw new Error(misplaced);
            throw conversationUrl || projectUrl ? new ContactPageError(failure) : new Error(failure);
          }
          await announceIdentity();
          // Nothing has been typed or clicked yet, so a provider that is already over its limit is a clean "not accepted" for the router to move past.
          if (before.limit) throw limited(before.limit);
          if (before.busy) throw conversationUrl ? new ContactPageError('This conversation is already generating a response.') : new Error('This conversation is already generating a response.');
          if (before.error) throw new Error(`${name}: ${before.error}`);
          // Without the earlier turns, the newest old reply would be taken for the answer to this message once the page catches up.
          if (conversationUrl && !before.userId) throw new Error(`The saved ${name} conversation did not show its messages. No prompt submitted.`);
          const pageId = browser.pageId;
          if (pageId === null) throw new Error(`${name} tab is not open.`);
          const scope = { name, host: driver.host, pathPattern, flags: driver.pathFlags };
          if (input.attachments.length > 0) await attach(input.attachments, scope);
          await input.onSubmitting();
          attempting = true;
          const sent = submission.parse(await browser.run(submitScript(pageId, scope, input.text, input.attachments.length, driver.attachmentTiles)));
          if (!sent.sent) {
            attempting = false;
            throw new Error(`${name} did not take the message because ${sent.reason}. Its page may have changed. Nothing was sent.`);
          }
          submitted = true;
          // The address of a new chat is only trusted once the page shows our prompt (see the loop below).
          if (saved && sent.url) await remember(sent.url);
          return before;
        };
        let before;
        try {
          try { before = await submit(); }
          catch (error) {
            if (submitted) throw error;
            if (isExpiredSession(error)) { await browser.reconnect(target); before = await submit(); }
            else if (/Unknown page \d+/.test(error instanceof Error ? error.message : String(error))) { browser.forgetPage(); before = await submit(); }
            else throw error;
          }
        } catch (error) {
          // Files staged in the composer would ride along with whatever is sent from this page next, so a failure before submission discards the page state.
          if (input.attachments.length > 0 && !submitted) browser.currentUrl = null;
          // The usual places held no limit notice, but the provider may have moved or reworded it: look at everything visible before calling this a plain failure.
          if (!submitted && !(error instanceof UsageLimitError)) {
            const page = await browser.evaluate(visibleNoticeScript).then(value => z.object({ limit: z.string().nullable(), seen: z.string().nullable() }).parse(value), () => null);
            if (page?.limit) throw limited(page.limit);
            if (page?.seen) options.logger(`${name} showed: ${page.seen}`);
          }
          // Nothing reached the provider unless the submit click itself was attempted, so the bridge may safely try this same message again.
          if (attempting || submitted || error instanceof NotSentError || error instanceof UsageLimitError) throw error;
          throw new NotSentError(error instanceof Error ? error.message : String(error), { cause: error });
        }
        // Wait for as long as the provider makes progress. A slow answer (long thinking, long generation) is not a failure, and a dropped BrowserOS
        // connection is retried rather than abandoned; only a page that stays silent for IDLE_LIMIT_MS, or the absolute ceiling, gives up.
        const startedAt = Date.now();
        let lastProgress = startedAt;
        let lastText = '';
        let lastFailure: unknown;
        let lastSeen = '';
        let failures = 0;
        let pinned = false;
        let foreignSince: number | null = null;
        while (Date.now() - startedAt < MAX_WAIT_MS) {
          let observed;
          try { observed = await inspect(submittedUserId); failures = 0; }
          catch (error) {
            if (Date.now() - lastProgress >= IDLE_LIMIT_MS) throw error;
            lastFailure = error; failures++;
            if (failures === 1 || failures % 10 === 0) options.logger(`Lost contact with ${name} (${error instanceof Error ? error.message : String(error)}); retrying. The submitted message is not resent.`);
            await setTimeout(Math.min(1000 * failures, 10000));
            try { if ((isExpiredSession(error) || !browser.connected) && saved) await browser.reconnect(saved); } catch (reconnectError) { lastFailure = reconnectError; }
            continue;
          }
          // A new chat has no saved address to check the tab against. If someone opened another conversation in the tab meanwhile, adopting it would send that
          // conversation's answer to this contact, so the page must show the prompt that was just sent.
          const ours = saved || !driver.isConversationPage(observed.url) ? true : showsPrompt(input.text, observed.prompt);
          if (ours === false) {
            foreignSince ??= Date.now();
            if (Date.now() - foreignSince >= FOREIGN_PAGE_LIMIT_MS) {
              browser.currentUrl = null;
              // The prompt did leave, so this counts as accepted: it is not repeated and the contact is told.
              await input.onSubmitted();
              throw new Error(`${name}'s tab was moved to another conversation before the new one could be saved.`);
            }
            await setTimeout(1000);
            continue;
          }
          foreignSince = null;
          if (ours) await remember(observed.url);
          if (observed.error) throw new Error(`${name}: ${observed.error}`);
          if (!submittedUserId && observed.userId && observed.userId !== before.userId) submittedUserId = observed.userId;
          const present = submittedUserId !== null && observed.userId === submittedUserId;
          if (saved && present && !acknowledged) {
            acknowledged = true;
            await input.onSubmitted();
          }
          // A reply that arrived in full wins over a limit notice shown beside it: the provider often warns right after the last allowed message.
          if (saved && submittedUserId && present && observed.assistantId && observed.complete && !observed.busy && (observed.text.trim() || observed.media)) return { conversationRef: saved, text: observed.text, blocks: await readBlocks(observed.text, submittedUserId) };
          if (observed.limit) throw limited(observed.limit);
          if (observed.busy || observed.text !== lastText) { lastProgress = Date.now(); lastText = observed.text; }
          if (Date.now() - lastProgress >= IDLE_LIMIT_MS) break;
          // The provider drops a finished turn that is far from the viewport (or leaves an empty shell of it), and the reply can no longer be read. Scroll to the
          // newest turn once the message is on the page so it stays mounted, and again whenever it goes missing. A message that never shows up at all gets
          // one scroll too, since its turn may simply not be mounted yet.
          const hollow = present && observed.complete && !observed.busy && !observed.text.trim() && !observed.media;
          lastSeen = !present ? `the submitted message is not on the ${name} page` : hollow ? 'the reply has no text on the page' : !observed.complete ? `${name} has not marked the reply complete` : '';
          const missing = submittedUserId !== null && (!present || hollow);
          const unseen = submittedUserId === null && Date.now() - startedAt >= 5000;
          if (missing || (!pinned && (submittedUserId !== null || unseen))) {
            pinned = true;
            await reveal(submittedUserId);
            await setTimeout(250);
            continue;
          }
          await setTimeout(1000);
        }
        const reason = lastFailure instanceof Error ? ` Last error: ${lastFailure.message}` : '';
        const seen = lastSeen ? ` Last seen: ${lastSeen}.` : '';
        throw new Error(`${name} response timed out after submission (no progress for ${Math.round(IDLE_LIMIT_MS / 60000)} minutes or over ${Math.round(MAX_WAIT_MS / 60000)} minutes total).${reason}${seen} Inspect the saved conversation; do not resend automatically.`);
      } finally { working = false; }
    },
  };
}
