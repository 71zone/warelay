import { setTimeout } from 'node:timers/promises';
import type { ProjectSite, ProvisioningPage } from '../browseros/provisioner.js';
import { parseProjectDialog } from '../browseros/project-dialog.js';
import { normalizeProjectUrl } from './references.js';

const unavailable = 'Claude did not show its Projects page. It may be signed out in BrowserOS, or its page changed.';
const noForm = 'Claude did not open its new-project form.';

/** Page script (evaluateInPage on https://claude.ai/projects) returning the visible label of the page header's "new project" button, or null. */
const newProjectLabelScript = String.raw`() => {
  const buttons = [...document.querySelectorAll('main header[data-cds="PageHeader"] button')];
  const labelled = buttons.filter(button => !button.getAttribute('aria-label') && (button.textContent || '').trim());
  const last = labelled[labelled.length - 1];
  return { path: location.pathname, label: last ? last.textContent.replace(/\s+/g, ' ').trim() : null };
}`;

/**
 * BrowserOS script that opens Claude's new-project dialog from /projects. Claude localizes every label, so the button is found by place: it is the last
 * button with a visible text and no aria-label in the Projects page header (the others are the icon-only search and sort buttons; observed live), and
 * only then matched to its snapshot ref by that text. It clicks that one button once and returns `{ reason }` instead of throwing.
 */
export function openCreateDialogScript(pageId: number): string {
  return `const page=browser.page(${pageId});
await page.waitForSelector('main header[data-cds="PageHeader"] button',{timeout:15000});
const found=(await page.evaluateInPage(${newProjectLabelScript})).value;
if(!found||!found.label||found.path!=='/projects') return {reason:${JSON.stringify(unavailable)}};
const snapshot=await page.snapshot({mode:'interactive'});
const collapse=text=>text.replace(/\\s+/g,' ').trim();
const matches=snapshot.refs.filter(ref=>ref.role==='button'&&collapse(ref.name)===found.label);
if(matches.length!==1) return {reason:${JSON.stringify(unavailable)}};
await page.click(matches[0].ref);
return {};`;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const refOf = /\[ref=(e\d+)\]/;

/** Each `dialog` block of a snapshot text, as its lines. */
function dialogs(snapshot: string): string[][] {
  const lines = snapshot.split('\n');
  const blocks: string[][] = [];
  for (const [at, line] of lines.entries()) {
    if (!/^\s*- dialog\b/.test(line)) continue;
    const depth = indentOf(line);
    const block: string[] = [];
    for (const row of lines.slice(at + 1)) {
      if (row.trim() && indentOf(row) <= depth) break;
      block.push(row);
    }
    blocks.push(block);
  }
  return blocks;
}

/**
 * Claude's new-project dialog opens with a "project coordinator" switch on, and in that variant the dialog is not a `form` and creates a coordinator project
 * (a different product, at /code/project/chan_…, not the /project/<uuid> kind warelay's links use). Returns the ref of that switch in the first dialog that has one
 * and no checkboxes, or null when there is none.
 */
export function coordinatorSwitchRef(snapshot: string): string | null {
  for (const block of dialogs(snapshot)) {
    if (block.some(row => /^\s*- (checkbox|form)\b/.test(row))) continue;
    const row = block.find(line => /^\s*- switch\b/.test(line));
    const ref = row && refOf.exec(row)?.[1];
    if (ref) return ref;
  }
  return null;
}

/**
 * Turning the coordinator off makes Claude ask why, in a dialog with reason checkboxes and the buttons close, skip and continue (continue stays disabled until a
 * reason is chosen). Returns the ref of skip, the enabled button before the disabled last one, or null when no such dialog is open. Nothing is submitted.
 */
export function surveySkipRef(snapshot: string): string | null {
  for (const block of dialogs(snapshot)) {
    if (!block.some(row => /^\s*- checkbox\b/.test(row))) continue;
    const buttons = block.filter(row => /^\s*- button\b/.test(row));
    const last = buttons[buttons.length - 1];
    const skip = buttons[buttons.length - 2];
    if (buttons.length >= 3 && last?.includes('[disabled]') && skip && !skip.includes('[disabled]')) return refOf.exec(skip)?.[1] ?? null;
  }
  return null;
}

/**
 * Leaves the dialog in its plain form variant: the coordinator switch is turned off once and the "why" question it raises is skipped, never answered.
 * Claude remembers the choice, so later creations find the form straight away. Resolves to a sentence when the form does not appear.
 */
export async function useStandardProject(page: ProvisioningPage, timeoutMs = 15_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let switched = false;
  let skipped = false;
  for (;;) {
    const snapshot = await page.snapshot();
    // The survey Claude raises when the coordinator is turned off is the dialog with reason checkboxes.
    const asking = dialogs(snapshot).some(block => block.some(row => /^\s*- checkbox\b/.test(row)));
    if (!asking && parseProjectDialog(snapshot)) return null;
    const skip = surveySkipRef(snapshot);
    const toggle = coordinatorSwitchRef(snapshot);
    if (skip && !skipped) { skipped = true; await page.click(skip); }
    else if (!asking && toggle && !switched) { switched = true; await page.click(toggle); }
    if (Date.now() >= deadline) return noForm;
    await setTimeout(500);
  }
}

export const claudeProjectSite: ProjectSite = {
  name: 'Claude',
  start: 'https://claude.ai/projects',
  openDialog: openCreateDialogScript,
  prepare: page => useStandardProject(page),
  projectRef(url) {
    try { return normalizeProjectUrl(url); } catch { return null; }
  },
};
