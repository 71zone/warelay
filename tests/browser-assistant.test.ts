import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createBrowserAssistant, type AssistantDriver } from '../src/adapters/browseros/assistant.js';
import { showsPrompt } from '../src/adapters/browseros/prompt.js';
import { destinationPathPattern, isConversationPage, isDestination, chatgptReferences } from '../src/adapters/chatgpt/references.js';
import { ContactPageError, NotSentError } from '../src/core/contracts.js';
import { createMediaStore } from '../src/infrastructure/media.js';

const HOME = 'https://chatgpt.com/';
const OURS = `${HOME}c/11111111-1111-4111-8111-111111111111`;
const FOREIGN = `${HOME}c/22222222-2222-4222-8222-222222222222`;

/** The delivery tab as the fake BrowserOS shows it. */
interface Page { url: string; userId: string | null; prompt: string | null; text: string; busy?: boolean }
const landing: Page = { url: HOME, userId: null, prompt: null, text: '' };

/** A driver whose page scripts are plain markers, so the fake BrowserOS below can answer each one. */
const driver: AssistantDriver = {
  id: 'chatgpt', name: 'ChatGPT', home: () => HOME, host: 'chatgpt.com', references: chatgptReferences,
  destinationPathPattern, isDestination, isConversationPage,
  inspectionScript: 'INSPECT', revealScript: 'REVEAL', extractionScript: 'EXTRACT', attachmentTiles: [], readProjects: async () => [],
};

/** Runs `check` against an adapter whose tab shows `page()`; `submit` is called when the prompt is sent, unless the page refuses it with the reason `refuse`. */
async function withBrowser(tab: { page: () => Page; submit: () => void; refuse?: string }, check: (adapter: ReturnType<typeof createBrowserAssistant>) => Promise<void>): Promise<void> {
  const answer = (code: string): unknown => {
    if (code.includes('INSPECT')) { const page = tab.page(); return { assistantId: page.text ? 'answer' : null, complete: page.text !== '', busy: false, error: null, limit: null, media: false, ...page }; }
    if (code.includes('pressed.state')) return tab.refuse ? { sent: false, reason: tab.refuse } : (tab.submit(), { sent: true, url: tab.page().url });
    if (code.includes('REVEAL')) return { found: true };
    if (code.includes('browser.open')) return { pageId: 1, missing: null, groupId: 'g' };
    if (code.includes('EXTRACT')) return null;
    if (code.includes('evaluateInPage')) return { limit: null, seen: null };
    return code.includes('listPages') ? [] : true;
  };
  const http = createServer((request, response) => {
    const server = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'run', inputSchema: { type: 'object' as const } }] }));
    server.setRequestHandler(CallToolRequestSchema, call => ({ content: [], structuredContent: { ok: true, value: answer(String(call.params.arguments?.code)) } }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    void server.connect(transport).then(() => transport.handleRequest(request, response));
  });
  await new Promise<void>(resolve => { http.listen(0, '127.0.0.1', resolve); });
  const media = await mkdtemp(join(tmpdir(), 'warelay-browser-'));
  const adapter = createBrowserAssistant(driver, { endpoint: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, logger: () => {}, media: createMediaStore(media) });
  try { await adapter.start(); await check(adapter); }
  finally { await adapter.stop(); http.closeAllConnections(); http.close(); await rm(media, { recursive: true, force: true }); }
}
const prompt = 'What is the capital of France?';
const request = (saved: string[], extra: { conversationRef?: string } = {}) => ({
  conversationRef: null, projectRef: null, text: prompt, attachments: [], ...extra,
  onConversation: async (ref: string) => { saved.push(ref); }, onSubmitting: async () => {}, onSubmitted: async () => {},
});

test('a page without a certain Send button leaves the message unsent, so it is safe to try again', async () => {
  await withBrowser({ page: () => landing, submit: () => assert.fail('must not send'), refuse: 'its Send button was not found' }, async adapter => {
    await assert.rejects(adapter.reply(request([])), (error: unknown) => error instanceof NotSentError && /Send button was not found/.test(error.message));
  });
});

test('a new chat takes the address of the page that shows the sent prompt', async () => {
  let page = landing;
  await withBrowser({ page: () => page, submit: () => { page = { url: OURS, userId: 'u1', prompt: `You said:\n${prompt}`, text: 'Paris' }; } }, async adapter => {
    const saved: string[] = [];
    const result = await adapter.reply(request(saved));
    assert.equal(result.text, 'Paris');
    assert.deepEqual(saved, [OURS]);
  });
});

test('a conversation someone opened in the tab right after the first prompt is never saved or answered from', async () => {
  let page = landing;
  await withBrowser({ page: () => page, submit: () => { page = { url: FOREIGN, userId: 'x9', prompt: 'My private medical question', text: 'Private answer' }; } }, async adapter => {
    const saved: string[] = [];
    let accepted = 0;
    await assert.rejects(adapter.reply({ ...request(saved), onSubmitted: async () => { accepted++; } }), /moved to another conversation/);
    assert.deepEqual(saved, []);
    assert.equal(accepted, 1);
  });
});

test('a saved chat that is gone or still answering is reported as the contact\'s own problem', async () => {
  await withBrowser({ page: () => landing, submit: () => assert.fail('must not send') }, async adapter => {
    await assert.rejects(adapter.reply(request([], { conversationRef: OURS })), ContactPageError);
  });
  await withBrowser({ page: () => ({ url: OURS, userId: 'u1', prompt, text: '', busy: true }), submit: () => assert.fail('must not send') }, async adapter => {
    await assert.rejects(adapter.reply(request([], { conversationRef: OURS })), ContactPageError);
  });
});

test('prompts are recognised however the page renders them, and other messages are not', () => {
  assert.equal(showsPrompt('**Bold** ask:\n\n- one\n- two', 'Bold ask: one two'), true);
  assert.equal(showsPrompt('mày biết HC 1.1 là gì à?', 'You said: mày biết HC 1.1 là gì à?'), true);
  assert.equal(showsPrompt(`start of a long note ${'word '.repeat(2000)}`, 'start of a long note word word word Show more'), true);
  assert.equal(showsPrompt('hello', `hello, ${'a very different and long message '.repeat(20)}`), false);
  assert.equal(showsPrompt('hello', 'goodbye'), false);
  assert.equal(showsPrompt('hello', null), null);
  assert.equal(showsPrompt('👍', 'anything'), true);
});
