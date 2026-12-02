import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { parseHTML } from 'linkedom';
import { createChatGPT } from '../src/adapters/chatgpt/chatgpt.js';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotSentError, UsageLimitError, type Attachment } from '../src/core/contracts.js';
import { createMediaStore } from '../src/infrastructure/media.js';

const rpcSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.object({ name: z.string().optional(), arguments: z.object({ code: z.string().optional(), action: z.string().optional(), groupId: z.string().optional(), url: z.string().optional() }).passthrough().optional() }).passthrough().optional() });

const projectA = 'g-p-00000000000000000000000000000001';
const projectB = 'g-p-00000000000000000000000000000002';
const urlA = `https://chatgpt.com/g/${projectA}`;
const urlB = `https://chatgpt.com/g/${projectB}`;

const mediaDirectory = join(tmpdir(), `warelay-chatgpt-media-${process.pid}`);
const media = createMediaStore(mediaDirectory);
after(async () => { await rm(mediaDirectory, { recursive: true, force: true }); });

interface Sidebar {
  projects: { id: string; name: string }[]; limit: number | null; revealed: boolean; collapsed: boolean; signedOut: boolean; hydrateAfter: number; reads: number;
  explorerCount: number | null; chatMoreClicks: number; recentsMoreClicks: number; toggles: number; signOutOnToggle: boolean;
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

// The same DOM shape ChatGPT renders: a Projects section (toggle, one container per project, an optional section-level "Show more"), a Recents section with its own "Show more", and the /projects explorer rows.
function runCatalogScript(state: State, script: string, mode: unknown, url: string): unknown {
  const sidebar = state.sidebar;
  const explorer = script.includes('data-project-row');
  if (!explorer && mode === 'read') sidebar.reads++;
  const hidden = sidebar.limit !== null && !sidebar.revealed && sidebar.projects.length > sidebar.limit;
  const visible = sidebar.collapsed || sidebar.reads <= sidebar.hydrateAfter ? [] : hidden ? sidebar.projects.slice(0, sidebar.limit ?? 0) : sidebar.projects;
  const count = sidebar.explorerCount ?? sidebar.projects.length;
  const html = `<h1>Projects</h1><nav>${sidebar.signedOut ? '<a data-testid="login-button">Log in</a>' : ''}<section data-app-action-sidebar-section-heading="Projects"><button data-app-action-sidebar-section-toggle aria-expanded="${!sidebar.collapsed}">Projects</button>`
    + visible.map(project => `<div data-sidebar-project-kind="local" data-sidebar-project-container-id="project:${project.id}"><div role="button" data-app-action-sidebar-project-id="${project.id}" data-app-action-sidebar-project-label="${escapeHtml(project.name)}">${escapeHtml(project.name)}</div><button data-chat-more>Show more</button></div>`).join('')
    + `${hidden && visible.length ? '<button data-section-more>Show more</button>' : ''}</section><section data-app-action-sidebar-section-heading="Recents"><button data-app-action-sidebar-section-toggle aria-expanded="true">Recents</button><button data-recents-more>Show more</button></section></nav>`
    + `<main><div data-projects-rows><div data-project-row="true"><button>Locked chats</button></div>${Array.from({ length: count }, (_, index) => `<div data-project-row="true"><button>Toggle project</button><button>Project actions for P${index}</button><button>Pin project</button><button>Start new chat in project</button></div>`).join('')}</div></main>`;
  const { document } = parseHTML(html);
  document.querySelector('[data-section-more]')?.addEventListener('click', () => { sidebar.revealed = true; });
  for (const button of Array.from(document.querySelectorAll('[data-chat-more]'))) button.addEventListener('click', () => { sidebar.chatMoreClicks++; });
  document.querySelector('[data-recents-more]')?.addEventListener('click', () => { sidebar.recentsMoreClicks++; });
  // The collapse state is account-wide presentation state shared by every tab, so it lives on the fixture rather than on a page.
  document.querySelector('section[data-app-action-sidebar-section-heading="Projects"] [data-app-action-sidebar-section-toggle]')?.addEventListener('click', () => { sidebar.collapsed = !sidebar.collapsed; sidebar.toggles++; if (sidebar.signOutOnToggle) sidebar.signedOut = true; });
  return runInNewContext(`(${script})(${JSON.stringify(mode)})`, { document, location: { href: url } });
}

function stageFakeAsset(rich: Rich, id: number): unknown {
  const asset = rich.assets.get(id);
  if (!asset) return { error: 'The asset is no longer on the page.' };
  if ('error' in asset) return asset;
  return { size: asset.bytes.length, mime: asset.mime, name: asset.name };
}

function readFakeChunk(rich: Rich, argument: unknown): unknown {
  const { id, offset, length } = z.object({ id: z.number(), offset: z.number(), length: z.number() }).parse(argument);
  const asset = rich.assets.get(id);
  if (!asset || 'error' in asset) return { error: 'The staged asset is gone.' };
  return { data: asset.bytes.subarray(offset, offset + length).toString('base64') };
}

/** An image or file ChatGPT offers for the current reply; `error` makes the page report a failed transfer. */
type FakeAsset = { mime: string; name: string | null; bytes: Buffer } | { error: string };
/** The composer, upload and reply-content side of the fake ChatGPT page. */
interface Rich {
  /** Ordered page actions: `upload`, `fill:<text>` and `send:<attachments staged>`. */
  events: string[]; uploads: string[][];
  /** Files currently held by the composer, and how many composer polls still report an unfinished upload. */
  staged: number; uploadPolls: number; uploadFails: boolean; menuOpen: boolean;
  /** After this many composer polls the composer silently loses its files (a reloaded tab); null never does. */
  composerPolls: number; dropAfterPolls: number | null;
  /** Overrides the reply text; null keeps 'Completed response'. `media` marks a reply with an image or file. */
  replyText: string | null; media: boolean;
  /** What the extraction script returns; an Error makes it throw. */
  extraction: unknown; assets: Map<number, FakeAsset>; released: number[];
  /** Table screenshots: the PNG the page's compositor returns (or a failure), how many captures ran, and the result size cap each capture script asked BrowserOS for. */
  shot: { png: Buffer; fails: boolean; captured: number; resultLimits: number[] };
}
interface State {
  initializations: number; submissions: number; disconnectOnSubmit: boolean; expireAfterSubmit: boolean; complete: boolean; initialTurns: number;
  reclaimedGroups: number; chatgptTabsOpened: number; opened: string[]; groupIdsOmitted: boolean; tabGroupListings: number;
  navigations: string[]; waits: string[]; submittedAt: string[]; conversations: number;
  /** When set, the sidebar read request is accepted and then never answered; `blockedClosed` counts those exchanges the client later aborted. */
  blockSidebarReads: boolean; blocked: number; blockedClosed: number;
  projects: Set<string>; redirects: Map<string, string>; slugConversations: boolean; driftAfterInspect: string | null; driftOnObserve: string | null;
  /** The usage-limit notice the page shows, null when none. */
  limit: string | null;
  sidebar: Sidebar; rich: Rich;
  /** ChatGPT unmounts a finished turn that is far from the viewport: after `vanishAfterReveals` scrolls to the end of the conversation the turn is gone, and one more scroll brings it back. */
  virtualization: { vanishAfterReveals: number | null; reveals: number; hidden: boolean };
}
interface Fixture { endpoint: string; expire(): void; tabs(): string[]; moveTabs(url: string): void; state: State }

async function withServer(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const opened: string[] = [];
  const state: State = {
    initializations: 0, submissions: 0, disconnectOnSubmit: false, expireAfterSubmit: false, complete: true, initialTurns: 0, reclaimedGroups: 0, chatgptTabsOpened: 0, opened, groupIdsOmitted: false, tabGroupListings: 0,
    navigations: [], waits: [], submittedAt: [], conversations: 0, blockSidebarReads: false, blocked: 0, blockedClosed: 0, projects: new Set([projectA, projectB]), redirects: new Map(), slugConversations: false, driftAfterInspect: null, driftOnObserve: null, limit: null,
    virtualization: { vanishAfterReveals: null, reveals: 0, hidden: false },
    sidebar: { projects: [], limit: null, revealed: false, collapsed: false, signedOut: false, hydrateAfter: 0, reads: 0, explorerCount: null, chatMoreClicks: 0, recentsMoreClicks: 0, toggles: 0, signOutOnToggle: false },
    rich: { events: [], uploads: [], staged: 0, uploadPolls: 0, uploadFails: false, menuOpen: false, composerPolls: 0, dropAfterPolls: null, replyText: null, media: false, extraction: null, assets: new Map(), released: [], shot: { png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]), fails: false, captured: 0, resultLimits: [] } },
  };
  const sessions = new Set<string>();
  const counts = new Map<string, number>();
  const landing = /^(https:\/\/chatgpt\.com\/g\/g-p-[0-9a-f]{32})(?:-[a-z]+)?\/project$/;
  let nextPage = 0;
  let disconnectCurrent = (): void => {};
  const pages = new Map<number, { id: number; owner: string; groupId: string; readonly url: string; move(url: string): void; goto(url: string): Promise<void>; waitForSelector(selector: string, options?: unknown): Promise<void>; snapshot(): Promise<unknown>; fill(ref: string, value: string): Promise<void>; click(ref: string): Promise<unknown>; upload(ref: string | null, files: string[]): Promise<unknown>; evaluateInPage(fn: unknown, target?: unknown): Promise<unknown>; cdp(method: string, params: string): Promise<unknown>; close(): Promise<void> }>();
  // What ChatGPT does with a navigation: canonicalize project landings, send missing projects home, or follow a scripted redirect.
  const resolve = (target: string): string => {
    const scripted = state.redirects.get(target);
    if (scripted) return scripted;
    const project = /^https:\/\/chatgpt\.com\/g\/(g-p-[0-9a-f]{32})(\/c\/[A-Za-z0-9-]+)?$/.exec(target);
    if (!project?.[1]) return target;
    if (!state.projects.has(project[1])) return 'https://chatgpt.com/';
    if (project[2]) return state.slugConversations ? `https://chatgpt.com/g/${project[1]}-example${project[2]}` : target;
    return `https://chatgpt.com/g/${project[1]}-example/project`;
  };
  const createPage = (target: string, owner: string) => {
    const id = ++nextPage;
    let url = resolve(target);
    state.opened.push(target);
    if (target.startsWith('https://chatgpt.com/')) state.chatgptTabsOpened++;
    const page = {
      id, owner, groupId: 'app-group', get url() { return url; },
      move: (next: string) => { url = next; },
      goto: async (next: string) => { url = resolve(next); state.opened.push(next); state.navigations.push(next); },
      waitForSelector: async (selector: string) => { state.waits.push(selector); },
      snapshot: async () => ({ url, refs: [{ role: 'textbox', name: /\/project$/.test(url) ? 'New chat in Example' : 'Ask ChatGPT', ref: 'editor' }, { role: 'button', name: 'Add files and more', ref: 'add' }, ...(state.rich.menuOpen ? [{ role: 'button', name: 'Add photos & files Upload from computer', ref: 'photos' }] : []), { role: 'button', name: 'Send', ref: 'send' }] }),
      fill: async (_ref: string, value: string) => { state.rich.events.push(`fill:${value}`); },
      upload: async (ref: string | null, files: string[]) => {
        if (ref !== null || !state.rich.menuOpen) throw new Error('No file chooser is open.');
        if (state.rich.uploadFails) throw new Error('Upload rejected');
        state.rich.menuOpen = false; state.rich.staged += files.length; state.rich.uploads.push(Array.from(files)); state.rich.events.push('upload');
        return { files, uploaded: files.length };
      },
      click: async (ref: string) => {
        if (ref === 'add') { state.rich.menuOpen = true; return undefined; }
        if (ref === 'photos') return { fileChooserOpen: true, multiple: true, page: id };
        state.rich.events.push(`send:${state.rich.staged}`); state.rich.staged = 0;
        state.submissions++; state.submittedAt.push(url);
        if (url === 'https://chatgpt.com/') url = `https://chatgpt.com/c/new-conversation-${++state.conversations}`;
        else {
          const landed = landing.exec(url);
          if (landed) url = `${landed[1]}${state.slugConversations ? '-example' : ''}/c/new-conversation-${++state.conversations}`;
        }
        state.opened.push(url); counts.set(url, (counts.get(url) ?? state.initialTurns) + 1);
        if (state.disconnectOnSubmit) disconnectCurrent();
        if (state.expireAfterSubmit) { sessions.clear(); state.expireAfterSubmit = false; }
        return undefined;
      },
      evaluateInPage: async (fn: unknown, argument?: unknown) => {
        const source = String(fn);
        if (source.includes('data-app-action-sidebar-project-id') || source.includes('data-project-row')) return { value: runCatalogScript(state, source, argument, url) };
        if (source.includes('data-composer-attachments') && !source.includes('data-conversation-role')) {
          if (state.rich.dropAfterPolls !== null && ++state.rich.composerPolls > state.rich.dropAfterPolls) state.rich.staged = 0;
          const uploading = state.rich.uploadPolls > 0 ? 1 : 0;
          if (uploading) state.rich.uploadPolls--;
          return { value: { tiles: state.rich.staged, uploading, error: null } };
        }
        if (source.includes('data-response-body')) {
          if (state.rich.extraction instanceof Error) throw state.rich.extraction;
          return { value: state.rich.extraction };
        }
        if (source.includes('data-wab-shot')) {
          // The measuring script gets the element id, the placing script an object.
          return { value: typeof argument === 'number' ? { width: 700, height: 400, cuts: [400], clipped: false, viewportWidth: 1200, viewportHeight: 1000 } : { x: 100, y: 1080, width: 700 } };
        }
        if (source.includes('data-wab-asset')) return { value: stageFakeAsset(state.rich, Number(argument)) };
        if (source.includes('arrayBuffer')) return { value: readFakeChunk(state.rich, argument) };
        if (source.includes('__wabAssets')) { state.rich.released.push(Number(argument)); return { value: true }; }
        if (source.includes('scrollerOf')) {
          if (state.submissions > 0) { state.virtualization.reveals++; state.virtualization.hidden = state.virtualization.vanishAfterReveals !== null && state.virtualization.reveals <= state.virtualization.vanishAfterReveals; }
          return { value: { found: !state.virtualization.hidden } };
        }
        const targetUser = argument;
        if (state.driftOnObserve && state.submissions > 0) { url = state.driftOnObserve; state.driftOnObserve = null; }
        const count = counts.get(url) ?? state.initialTurns;
        const userId = count ? `user-${count}` : null;
        const matched = !targetUser || targetUser === userId;
        const text = state.rich.replyText ?? 'Completed response';
        const value = { url, users: Math.min(count, 5), assistants: Math.min(state.complete ? count : Math.max(0, count - 1), 5), userId: matched ? userId : null, assistantId: matched && count && state.complete ? `assistant-${count}` : null, text: matched && state.complete && count ? text : '', complete: matched && state.complete, busy: !state.complete && count > 0, error: null, limit: state.limit, media: state.rich.media };
        if (state.driftAfterInspect) { url = state.driftAfterInspect; state.driftAfterInspect = null; }
        return { value: state.virtualization.hidden ? { ...value, userId: null, assistantId: null, text: '', complete: false, busy: false } : value };
      },
      cdp: async (method: string, params: string) => {
        if (method !== 'Page.captureScreenshot' || JSON.parse(params).format !== 'png') throw new Error('Unexpected CDP call');
        if (state.rich.shot.fails) throw new Error('native_feature_unavailable');
        state.rich.shot.captured++;
        return { data: state.rich.shot.png.toString('base64') };
      },
      close: async () => { pages.delete(id); },
    };
    pages.set(id, page); return page;
  };
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET') { response.writeHead(405).end(); return; }
      if (request.method === 'DELETE') { response.writeHead(200).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const rpc = rpcSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
      const header = request.headers['mcp-session-id'];
      const sessionId = typeof header === 'string' ? header : undefined;
      if (rpc.method !== 'initialize' && (!sessionId || !sessions.has(sessionId))) {
        response.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found: Session not found'); return;
      }
      if (rpc.id === undefined) { response.writeHead(202).end(); return; }
      let result: unknown;
      if (rpc.method === 'initialize') {
        const id = `session-${++state.initializations}`; sessions.add(id);
        response.setHeader('mcp-session-id', id);
        result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'browseros-neo', version: 'test' } };
      } else if (rpc.method === 'ping') result = {};
      else if (rpc.method === 'tools/list') result = { tools: ['run', 'tabs'].map(name => ({ name, description: name, inputSchema: { type: 'object', additionalProperties: true } })) };
      else if (rpc.method === 'tools/call') {
        if (!sessionId) throw new Error('No MCP session');
        if (rpc.params?.name === 'tabs') {
          if (rpc.params.arguments?.action !== 'new' || rpc.params.arguments.groupId !== 'app-group') throw new Error('Invalid group recovery');
          createPage('about:blank', sessionId); state.reclaimedGroups++;
          result = { content: [{ type: 'text', text: 'Group reclaimed' }] };
        } else {
          const code = rpc.params?.arguments?.code;
          if (!code) throw new Error('Missing script');
          if (code.includes('Page.captureScreenshot')) state.rich.shot.resultLimits.push(z.number().parse(rpc.params?.arguments?.maxChars));
          if (state.blockSidebarReads && code.includes('data-app-action-sidebar-project-id')) {
            state.blocked++;
            response.once('close', () => { state.blockedClosed++; });
            return;
          }
          disconnectCurrent = () => { request.socket.destroy(); };
          const browser = {
            pages: { list: async () => [...pages.values()].map(page => ({ pageId: page.id, url: page.url, ...(state.groupIdsOmitted ? {} : { groupId: page.groupId }), ownership: page.owner === sessionId ? 'mine' : 'other-agent' })) },
            // The official Docker image reports membership only here, never on the page records.
            tabGroups: async (options: { action: string }) => {
              if (options.action !== 'list') throw new Error('Unexpected tab group action');
              state.tabGroupListings++;
              const pageIds = [...pages.values()].map(page => page.id);
              return { count: pageIds.length ? 1 : 0, groups: pageIds.length ? [{ groupId: 'app-group', pageIds }] : [] };
            },
            open: async (url: string) => { state.navigations.push(url); return createPage(url, sessionId); },
            page: (id: number) => { const page = pages.get(id); if (!page) throw new Error('Unknown page'); return page; },
          };
          const value: unknown = await runInNewContext(`(async () => { ${code} })()`, { browser });
          result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, value }) }], structuredContent: { ok: true, value } };
        }
      } else throw new Error(`Unexpected method: ${rpc.method}`);
      if (!response.destroyed) response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    } catch (error) { if (!response.destroyed) response.writeHead(500).end(error instanceof Error ? error.message : String(error)); }
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server address');
  try { await run({ endpoint: `http://127.0.0.1:${address.port}/mcp`, expire: () => sessions.clear(), tabs: () => [...pages.values()].map(page => page.url), moveTabs: url => { for (const page of pages.values()) page.move(url); }, state }); }
  finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise;
  }
}

const quiet = { attachments: [] as Attachment[], onConversation: async (): Promise<void> => {}, onSubmitted: async (): Promise<void> => {} };

test('expired MCP sessions reconnect before submission and keep the saved conversation', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start(); fixture.expire();
      const reply = await browser.reply({ conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'A new message', ...quiet });
      assert.equal(reply.conversationRef, 'https://chatgpt.com/c/existing');
      assert.equal(fixture.state.initializations, 2);
      assert.equal(fixture.state.submissions, 1);
      assert.equal(fixture.state.chatgptTabsOpened, 1);
      assert.equal(fixture.state.reclaimedGroups, 1);
      assert.deepEqual(fixture.tabs(), ['https://chatgpt.com/c/existing']);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('a lost response after submitting never causes another submission', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    let acknowledgements = 0;
    try {
      await browser.start(); fixture.state.disconnectOnSubmit = true;
      await assert.rejects(browser.reply({ conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'Send once', attachments: [], onConversation: async () => {}, onSubmitted: async () => { acknowledgements++; } }));
      assert.equal(fixture.state.submissions, 1);
      assert.equal(fixture.state.initializations, 1);
      assert.equal(acknowledgements, 0);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('session expiry during observation reopens the known conversation without resubmitting', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start(); fixture.state.expireAfterSubmit = true;
      const reply = await browser.reply({ conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'Send once', ...quiet });
      assert.equal(reply.conversationRef, 'https://chatgpt.com/c/existing');
      assert.equal(fixture.state.submissions, 1);
      assert.equal(fixture.state.initializations, 2);
      assert.equal(fixture.state.chatgptTabsOpened, 1);
      assert.deepEqual(fixture.tabs(), ['https://chatgpt.com/c/existing']);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('prompt acceptance is acknowledged once before the assistant response completes', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    let acknowledgements = 0;
    try {
      await browser.start(); fixture.state.complete = false;
      const reply = await browser.reply({
        conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'Accept before generating', attachments: [],
        onConversation: async () => {},
        onSubmitted: async () => {
          assert.equal(fixture.state.complete, false);
          acknowledgements++;
          fixture.state.complete = true;
        },
      });
      assert.equal(acknowledgements, 1);
      assert.equal(fixture.state.submissions, 1);
      assert.equal(reply.text, 'Completed response');
    } finally { await browser.stop().catch(() => undefined); }
  });
});

const limitNotice = "You've reached the current usage cap for GPT-5. Try again after 3:45 PM.";

test('a usage-limit notice before submitting is thrown as UsageLimitError and nothing is submitted', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start(); fixture.state.limit = limitNotice;
      const failure = await browser.reply({ conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'Too late', ...quiet }).then(() => null, (error: unknown) => error);
      assert.ok(failure instanceof UsageLimitError && !(failure instanceof NotSentError));
      assert.equal(failure.provider, 'chatgpt');
      assert.ok(failure.resetAt !== null && new Date(failure.resetAt).getMinutes() === 45);
      assert.equal(fixture.state.submissions, 0);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('a usage-limit notice that appears after submitting is thrown as UsageLimitError without a second submission', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start(); fixture.state.complete = false;
      const failure = await browser.reply({ conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'Accepted first', ...quiet, onSubmitted: async () => { fixture.state.limit = limitNotice; } }).then(() => null, (error: unknown) => error);
      assert.ok(failure instanceof UsageLimitError);
      assert.equal(fixture.state.submissions, 1);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('a reply that completed in full is delivered even when a limit notice shows beside it', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start(); fixture.state.complete = false;
      const reply = await browser.reply({ conversationRef: 'https://chatgpt.com/c/existing', projectRef: null, text: 'Last one', ...quiet, onSubmitted: async () => { fixture.state.limit = limitNotice; fixture.state.complete = true; } });
      assert.equal(reply.text, 'Completed response');
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('a deleted project that falls back to the home page is never submitted to', async () => {
  await withServer(async fixture => {
    fixture.state.projects.delete(projectA);
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await assert.rejects(browser.start().then(() => browser.reply({ conversationRef: null, projectRef: urlA, text: 'Never sent', ...quiet })), /project did not load/);
      assert.equal(fixture.state.submissions, 0);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('a saved project conversation that redirects elsewhere is never submitted to', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start();
      fixture.state.redirects.set(`${urlA}/c/existing`, `${urlB}-other/project`);
      await assert.rejects(browser.reply({ conversationRef: `${urlA}/c/existing`, projectRef: urlA, text: 'Never sent', ...quiet }), /Saved conversation did not load/);
      assert.equal(fixture.state.submissions, 0);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

test('a tab that leaves the project between inspection and sending is never submitted to', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    try {
      await browser.start();
      fixture.state.driftAfterInspect = 'https://chatgpt.com/';
      await assert.rejects(browser.reply({ conversationRef: null, projectRef: urlA, text: 'Never sent', ...quiet }));
      assert.equal(fixture.state.submissions, 0);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

async function photo(name = 'photo.png'): Promise<Attachment> {
  const path = await media.allocate(name);
  await writeFile(path, Buffer.from('not really a png'));
  return { kind: 'image', path, fileName: name, mimeType: 'image/png' };
}

test('a failed upload is a pre-submit failure the bridge may retry, and the retry starts from a freshly loaded page', async () => {
  await withServer(async fixture => {
    const browser = createChatGPT({ endpoint: fixture.endpoint, logger: () => {}, media });
    const file = await photo();
    const conversation = 'https://chatgpt.com/c/existing';
    try {
      await browser.start();
      fixture.state.rich.uploadFails = true;
      await assert.rejects(browser.reply({ conversationRef: conversation, projectRef: null, text: 'caption', ...quiet, attachments: [file] }), NotSentError);
      assert.equal(fixture.state.submissions, 0);
      assert.deepEqual(fixture.state.rich.events, []);
      const navigations = fixture.state.navigations.length;
      fixture.state.rich.uploadFails = false;
      await browser.reply({ conversationRef: conversation, projectRef: null, text: 'caption', ...quiet, attachments: [file] });
      assert.equal(fixture.state.navigations.length, navigations + 1, 'a half-filled composer is discarded by reloading the conversation');
      assert.deepEqual(fixture.state.rich.events, ['upload', 'fill:caption', 'send:1']);
      assert.equal(fixture.state.submissions, 1);
    } finally { await browser.stop().catch(() => undefined); }
  });
});

