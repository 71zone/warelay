import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { z } from 'zod';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Attachment } from '../../core/contracts.js';

/**
 * BrowserOS Neo 0.0.116 replaced its page SDK (`browser.page(id)`, `snapshot()`, `fill(ref)`…) with Playwright's API, dropped every tool but `run`, and stopped
 * accepting `maxChars`. Older servers, including the Docker image, still speak the first one, which is what warelay's scripts are written in. This module runs
 * those same scripts on a Playwright server.
 */
export function isPlaywrightRun(run: Tool): boolean {
  const properties = run.inputSchema.properties;
  return !!properties && 'code' in properties && !('maxChars' in properties);
}

/** A result over this many characters comes back as a saved output: the server refuses a returned value over 256 KiB, and a character takes up to 3 bytes. */
const INLINE_CHARS = 80_000;
/** Slices of a saved output fetched per call (64 KiB each, base64), which keeps each reply under the same cap. */
const SLICES_PER_READ = 2;

/**
 * Script source of the older `browser` object on top of Playwright, limited to the calls warelay's scripts make. Page ids are tab ids, and the task that owns a
 * tab takes the place of its tab group. `files` holds the bytes of the files a script may upload, by path: the server itself only reads the downloads folder.
 */
const facade = String.raw`(files) => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const payload = path => {
    const file = files[path];
    if (!file) throw new Error('No bytes were provided for the file to upload.');
    return { name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.data, 'base64') };
  };
  const refsOf = text => {
    const refs = [];
    for (const raw of text.split('\n')) {
      const quoted = /^\s*- '(.*)'(:.*)?$/.exec(raw);
      const line = quoted ? '- ' + quoted[1].replaceAll("''", "'") : raw;
      const found = /^\s*- ([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?(?: \[[^\]]*\])*? \[ref=(\w+)\]/i.exec(line);
      if (!found) continue;
      let name = '';
      try { name = found[2] ? JSON.parse(found[2]) : ''; } catch { name = found[2].slice(1, -1); }
      refs.push({ role: found[1], name, ref: found[3] });
    }
    return refs;
  };
  const wrap = page => {
    const selectors = [];
    const seen = new Map();
    const read = async () => {
      const text = await page.ariaSnapshot({ mode: 'full', text: true });
      const refs = refsOf(text);
      for (const item of refs) seen.set(item.ref, item);
      return { text, url: page.url(), refs };
    };
    // A page that has just loaded can keep a button disabled for a moment, or draw the element again, which retires its ref: wait for it, and take over the
    // only element with the same role and name.
    const usable = async ref => {
      const wanted = seen.get(ref);
      for (let waited = 0; ; waited += 250) {
        const target = page.getByRef(ref);
        try {
          if (!await target.isDisabled({ timeout: 5000 })) return target;
          if (waited >= 3000) throw new Error('Element is disabled.');
        } catch (error) {
          if (!wanted || waited >= 3000 || !/not on the page any ?more/i.test(String(error.message))) throw error;
          const same = (await read()).refs.filter(item => item.role === wanted.role && item.name === wanted.name);
          if (same.length === 1) ref = same[0].ref;
        }
        await sleep(250);
      }
    };
    return {
      id: page.tabId,
      goto: url => page.goto(url),
      close: () => page.close(),
      snapshot: read,
      click: async ref => (await usable(ref)).click({ timeout: 5000 }),
      fill: async (ref, value) => (await usable(ref)).fill(value, { timeout: 10000 }),
      fillSelector: (selector, value) => page.locator(selector).fill(value, { timeout: 10000 }),
      waitForSelector: (selector, options) => page.locator(selector).first().waitFor(options),
      async evaluateInPage(script, ...args) {
        return { value: await page.evaluate('(' + String(script) + ')(' + args.map(arg => JSON.stringify(arg) ?? 'undefined').join(',') + ')') };
      },
      async cdp(method, json) {
        const input = JSON.parse(json);
        if (method === 'DOM.getDocument') return { root: { nodeId: 0 } };
        if (method === 'DOM.querySelector') return { nodeId: await page.locator(input.selector).count() ? selectors.push(input.selector) : 0 };
        if (method === 'DOM.setFileInputFiles') return page.locator(selectors[input.nodeId - 1]).first().setInputFiles(input.files.map(payload));
        if (method === 'Page.captureScreenshot') {
          const scroll = await page.evaluate('({x:scrollX,y:scrollY})');
          const { x, y, width, height } = input.clip;
          return { data: (await page.screenshot({ clip: { x: x - scroll.x, y: y - scroll.y, width, height } })).toString('base64') };
        }
        throw new Error('Unsupported browser command ' + method + '.');
      },
    };
  };
  return {
    page(id) {
      const page = context.pages().find(item => item.tabId === id);
      if (!page) throw new Error('Unknown page ' + id + '.');
      return wrap(page);
    },
    async open(url) {
      const page = await (await neo.createTask('warelay')).newPage();
      try { await page.goto(url); } catch (error) { await page.close().catch(() => undefined); throw error; }
      return wrap(page);
    },
    pages: { list: async () => context.pages().map(page => ({ pageId: page.tabId, groupId: page.taskId ?? null, url: page.url() })) },
    tabGroups: async () => ({ groups: [] }),
  };
}`;

const failed = z.object({ 'com.browseros.neo/run': z.object({ error: z.object({ message: z.string() }) }) });
const inline = z.object({ value: z.unknown() }).strict();
const saved = z.object({ outputId: z.string(), part: z.string(), bytes: z.number() });
const slices = z.object({ data: z.array(z.string()), next: z.number().nullable() });

/**
 * Time one run may take. When the browser is throttled every page call takes a second or more, and a run cut off while it sends leaves warelay unable to tell
 * whether the message left, which pauses the contact. So this is well above what a slow send needs.
 */
const RUN_LIMIT_MS = 90_000;
/** Runs `code` as is on a Playwright server and returns the JSON value it returned. */
async function call(client: Client, runName: string, code: string, signal?: AbortSignal): Promise<unknown> {
  const result = await client.callTool({ name: runName, arguments: { code, timeout: RUN_LIMIT_MS } }, undefined, { timeout: RUN_LIMIT_MS + 10_000, signal })
    .catch((error: unknown) => { throw signal?.aborted ? signal.reason : error; });
  const text = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(result.content).find(item => item.type === 'text')?.text ?? '';
  if (result.isError) {
    const reported = failed.safeParse(result._meta);
    const message = reported.success ? reported.data['com.browseros.neo/run'].error.message : text;
    // Only the first line: Playwright appends a call log that can quote what was typed.
    const reason = (message.split('\n')[0] ?? '').replace(/^Error: /, '').replace(/ \(run:\d+:\d+\)$/, '').slice(0, 200);
    throw new Error(`BrowserOS rejected the operation: ${reason}`);
  }
  try { return JSON.parse(text); } catch { throw new Error('Unsupported BrowserOS run response. Update warelay or check the MCP endpoint.'); }
}

/** Runs a script written for the older SDK on a Playwright server; `files` are the attachments it uploads. */
export async function runOnPlaywright(client: Client, runName: string, code: string, signal?: AbortSignal, files: readonly Attachment[] = []): Promise<unknown> {
  const bytes = Object.fromEntries(await Promise.all(files.map(async file => [file.path, { name: basename(file.path), mimeType: file.mimeType, data: await readFile(file.path, 'base64') }] as const)));
  const answer = await call(client, runName, `const value=await(async(browser)=>{${code}\n})((${facade})(${JSON.stringify(bytes)}));const json=JSON.stringify({value});return json.length>${INLINE_CHARS}?Buffer.from(json):{value};`, signal);
  const output = saved.safeParse(answer);
  if (!output.success) return inline.parse(answer).value;
  const parts: Buffer[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const read = slices.parse(await call(client, runName, `const data=[];let next=${offset};for(let i=0;i<${SLICES_PER_READ}&&next!==null;i++){const slice=await neo.readOutput({outputId:${JSON.stringify(output.data.outputId)},part:${JSON.stringify(output.data.part)},offset:next,limit:65536,encoding:'base64'});data.push(slice.data);next=slice.eof?null:slice.nextOffset??null;}return {data,next};`, signal));
    parts.push(...read.data.map(slice => Buffer.from(slice, 'base64')));
    if (read.next !== null && read.next <= offset) throw new Error('BrowserOS returned an incomplete large result.');
    offset = read.next;
  }
  const whole = Buffer.concat(parts);
  if (whole.length !== output.data.bytes) throw new Error('BrowserOS returned an incomplete large result.');
  return inline.parse(JSON.parse(whole.toString('utf8'))).value;
}
