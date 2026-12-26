import { z } from 'zod';
import type { Outcome } from '../../core/ports.js';

/** Longest project name warelay creates on an assistant; longer names are refused before any browser is touched. */
export const MAX_PROJECT_NAME_LENGTH = 100;

/**
 * Canonical form of a requested project name: Unicode NFC, whitespace runs collapsed to one space, trimmed.
 * Control characters and an empty or over-long name are refused with a sentence that is safe to show to the person who asked.
 */
export function normalizeProjectName(requested: string): Outcome<string> {
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(requested.replace(/\s/g, ' '))) return { ok: false, reason: 'The project name contains characters that cannot be used.' };
  const name = requested.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, reason: 'The project name is empty.' };
  if ([...name].length > MAX_PROJECT_NAME_LENGTH) return { ok: false, reason: `The project name is longer than ${MAX_PROJECT_NAME_LENGTH} characters.` };
  return { ok: true, value: name };
}

/** The new-project form read from a page snapshot: its name field, the text in it and its submit button. */
export interface ProjectDialog { nameRef: string; value: string; submitRef: string; submitDisabled: boolean }

const indentOf = (line: string): number => line.length - line.trimStart().length;
const refOf = /\[ref=(e\d+)\]/;
const fieldValue = /\[ref=e\d+\][^:]*(?::\s*(.*\S))?\s*$/;

/** Lines of the block opened by the line at `start`: everything after it that is indented deeper. */
function blockAfter(lines: string[], start: number): string[] {
  const depth = indentOf(lines[start] ?? '');
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && indentOf(line) <= depth) break;
    block.push(line);
  }
  return block;
}

/**
 * Reads the new-project form out of a full (not interactive-only) BrowserOS snapshot text, without relying on any label, which the sites localize:
 * it is the `form` inside a `dialog`, its name field is the first textbox in it and its submit button is the last button in it (observed on ChatGPT and Claude;
 * ChatGPT lists its close button after the form and Claude lists cancel before the submit button). A dialog that holds checkboxes is a survey, not this form.
 * Returns null when no such form with a textbox and a button is present.
 */
export function parseProjectDialog(snapshot: string): ProjectDialog | null {
  const lines = snapshot.split('\n');
  for (const [at, line] of lines.entries()) {
    if (!/^\s*- dialog\b/.test(line)) continue;
    const dialog = blockAfter(lines, at);
    if (dialog.some(row => /^\s*- checkbox\b/.test(row))) continue;
    const form = dialog.findIndex(row => /^\s*- form\b/.test(row));
    if (form < 0) continue;
    let nameRef: string | null = null;
    let value = '';
    let submit: { ref: string; disabled: boolean } | null = null;
    for (const row of blockAfter(dialog, form)) {
      const ref = refOf.exec(row)?.[1];
      if (!ref) continue;
      if (/^\s*- textbox\b/.test(row) && nameRef === null) {
        nameRef = ref;
        const shown = fieldValue.exec(row)?.[1];
        if (shown) {
          // Newer BrowserOS prints a value bare and quotes it only when YAML needs it.
          try { value = shown.startsWith('"') ? z.string().parse(JSON.parse(shown)) : shown; } catch { /* not a readable value: leave empty */ }
        }
      } else if (/^\s*- button\b/.test(row)) submit = { ref, disabled: row.includes('[disabled]') };
    }
    if (nameRef && submit) return { nameRef, value, submitRef: submit.ref, submitDisabled: submit.disabled };
  }
  return null;
}

/** What a project page shows about itself: the address, the tab title and every top-level heading. */
export interface PageNames { url: string; title: string; headings: string[] }

/** Page script (BrowserOS evaluateInPage) that reads {@link PageNames}. */
export const pageNamesScript = String.raw`() => ({
  url: location.href,
  title: document.title || '',
  headings: [...document.querySelectorAll('main h1, [role="main"] h1, h1')].map(heading => heading.textContent || '').slice(0, 8),
})`;

const collapse = (text: string): string => text.normalize('NFC').replace(/\s+/g, ' ').trim();

/** True when a heading of the page, or its tab title once the site's own name is removed, is exactly the requested project name. */
export function pageShowsName(page: PageNames, name: string, siteName: string): boolean {
  const wanted = collapse(name);
  const site = siteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const title = collapse(page.title).replace(new RegExp(`^${site}\\s*[-–—|·:]\\s*`, 'i'), '').replace(new RegExp(`\\s*[-–—|·:]\\s*${site}$`, 'i'), '');
  return page.headings.some(heading => collapse(heading) === wanted) || title === wanted;
}
