import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import type { Logger, ProviderId } from '../../core/contracts.js';
import type { Outcome, WorkspaceProvisioner } from '../../core/ports.js';
import { parseLocalMcpEndpoint } from '../../infrastructure/loopback.js';
import { chatgptProjectSite } from '../chatgpt/create-project.js';
import { claudeProjectSite } from '../claude/create-project.js';
import { openMcp, runScript } from './mcp.js';
import { normalizeProjectName, pageNamesScript, pageShowsName, parseProjectDialog, type PageNames } from './project-dialog.js';

/** One assistant's project-creation recipe: where to start and how to reach its new-project form. Everything after the form is shared. */
export interface ProjectSite {
  /** Display name for messages and for reading the page title. */
  name: string;
  /** The page the scratch tab opens on. It must not itself be a project page. */
  start: string;
  /** BrowserOS script for the scratch tab `pageId` that opens the new-project form and returns `{ reason }` (a user-safe sentence) when it cannot. */
  openDialog(pageId: number): string;
  /** Optional steps between opening the form and filling it (a default the site pre-selects that would create the wrong kind of project); a user-safe sentence when they cannot be done. */
  prepare?(page: ProvisioningPage): Promise<string | null>;
  /** The canonical project reference when `url` is a project page of this assistant, otherwise null. */
  projectRef(url: string): string | null;
}

/** The scratch tab, reduced to the few observations and actions creation needs. Every method works on one tab that nobody else uses. */
export interface ProvisioningPage {
  /** Opens the new-project form; a sentence when the page does not offer it, null when its button was clicked. */
  openDialog(): Promise<string | null>;
  /** Full snapshot text of the page. */
  snapshot(): Promise<string>;
  /** Types `value` into the field `ref` and returns the snapshot text afterwards. */
  fill(ref: string, value: string): Promise<string>;
  /** Presses the button `ref` once. */
  click(ref: string): Promise<void>;
  observe(): Promise<PageNames>;
}

export interface ProvisioningTiming {
  /** The form must appear within this long after its button was clicked. */
  formMs: number;
  /** After submitting, the new project's page must show up within this long. */
  confirmMs: number;
  pollMs: number;
}

const defaultTiming: ProvisioningTiming = { formMs: 10_000, confirmMs: 30_000, pollMs: 750 };

const fail = (reason: string): Outcome<never> => ({ ok: false, reason });

/**
 * Creates one project through `page` and returns its canonical reference, or why that was not possible. The submit button is pressed at most once: after
 * it, only reads happen, and a result that cannot be confirmed from the page is reported as such (the project may exist) instead of being tried again.
 */
export async function provision(site: ProjectSite, page: ProvisioningPage, requested: string, timing: ProvisioningTiming = defaultTiming): Promise<Outcome<string>> {
  const named = normalizeProjectName(requested);
  if (!named.ok) return named;
  const name = named.value;
  const blocked = await page.openDialog() ?? await site.prepare?.(page) ?? null;
  if (blocked) return fail(blocked);

  const deadline = Date.now() + timing.formMs;
  let form = parseProjectDialog(await page.snapshot());
  while (!form && Date.now() < deadline) {
    await setTimeout(timing.pollMs);
    form = parseProjectDialog(await page.snapshot());
  }
  if (!form || form.value !== '') return fail(`${site.name} did not open its new-project form.`);
  const filled = parseProjectDialog(await page.fill(form.nameRef, name));
  if (filled?.value !== name || filled.submitRef !== form.submitRef || filled.submitDisabled) return fail(`${site.name} did not accept the project name.`);

  let clicked = true;
  try { await page.click(form.submitRef); } catch { clicked = false; }

  const confirmBy = Date.now() + timing.confirmMs;
  let seen: PageNames | null = null;
  for (;;) {
    try {
      seen = await page.observe();
      const ref = site.projectRef(seen.url);
      if (ref && pageShowsName(seen, name, site.name)) return { ok: true, value: ref };
    } catch { /* the page is mid-navigation; read again */ }
    if (Date.now() >= confirmBy) break;
    await setTimeout(timing.pollMs);
  }
  if (seen && site.projectRef(seen.url)) return fail(`${site.name} opened a project that is not named as asked. Check ${site.name} before trying again.`);
  const unsure = clicked ? 'did not confirm the new project' : 'did not take the request';
  return fail(`${site.name} ${unsure}. It may still have been created, so check ${site.name} before trying again.`);
}

const pageNames = z.object({ url: z.string(), title: z.string(), headings: z.array(z.string()) });
const blockedReason = z.object({ reason: z.string().optional() });
const evaluated = z.object({ value: z.unknown() });
const SCRATCH_CLEANUP_MS = 5000;

/** Opens `site.start` in a scratch tab of a fresh MCP client (its own tab group, like the project catalog), runs `use` on it and always closes the tab and the client. */
async function withScratchTab<T>(endpoint: URL, site: ProjectSite, use: (page: ProvisioningPage) => Promise<T>): Promise<T> {
  const connection = await openMcp(endpoint);
  let handle: string | undefined;
  const run = async (code: string, signal?: AbortSignal): Promise<unknown> => {
    const result = await runScript(connection, code, handle, signal);
    handle = result.session;
    return result.value;
  };
  let pageId: number | null = null;
  try {
    pageId = z.number().parse(await run(`const page=await browser.open(${JSON.stringify(site.start)});return page.id;`));
    const id = pageId;
    return await use({
      async openDialog() { return blockedReason.parse(await run(site.openDialog(id))).reason ?? null; },
      async snapshot() { return z.string().parse(await run(`return (await browser.page(${id}).snapshot()).text;`)); },
      async fill(ref, value) {
        return z.string().parse(await run(`const page=browser.page(${id});await page.fill(${JSON.stringify(ref)},${JSON.stringify(value)});return (await page.snapshot()).text;`));
      },
      async click(ref) { await run(`await browser.page(${id}).click(${JSON.stringify(ref)});return true;`); },
      async observe() { return pageNames.parse(evaluated.parse(await run(`return await browser.page(${id}).evaluateInPage(${pageNamesScript});`)).value); },
    });
  } finally {
    try { if (pageId !== null) await run(`await browser.page(${pageId}).close();return true;`, AbortSignal.timeout(SCRATCH_CLEANUP_MS)); } catch { /* the tab is already gone, or the browser is; nothing else to clean */ }
    await connection.client.close().catch(() => undefined);
  }
}

/**
 * Creates projects on the assistants' websites through BrowserOS Neo, in a scratch tab of its own MCP client, never in a delivery tab or the user's own tabs.
 * Creations run one at a time. Gemini is not supported: its Gems and notebooks are not projects and the web app has no equivalent container.
 */
export function createWorkspaceProvisioner(options: { endpoint: string; logger: Logger }): WorkspaceProvisioner {
  const endpoint = parseLocalMcpEndpoint(options.endpoint);
  const sites: Record<ProviderId, ProjectSite | undefined> = { chatgpt: chatgptProjectSite, claude: claudeProjectSite };
  const siteOf = (provider: ProviderId): ProjectSite | undefined => Object.hasOwn(sites, provider) ? sites[provider] : undefined;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    supports: provider => siteOf(provider) !== undefined,
    create(provider, name) {
      const site = siteOf(provider);
      if (!site) return Promise.resolve(fail('This assistant has no projects to create.'));
      const attempt = queue.then(async (): Promise<Outcome<string>> => {
        try { return await withScratchTab(endpoint, site, page => provision(site, page, name)); }
        catch (error) {
          options.logger(`Could not create the ${site.name} project: ${error instanceof Error ? error.message : String(error)}`);
          return fail(`Could not reach ${site.name} through BrowserOS. Check that BrowserOS is running and ${site.name} is signed in.`);
        }
      });
      queue = attempt.catch(() => undefined);
      return attempt;
    },
  };
}
