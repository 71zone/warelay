import { markdownExtractionScript } from '../browseros/markdown-extraction.js';
import { locateTurn } from './dom.js';

/**
 * Page script (BrowserOS evaluateInPage) that converts the assistant message of the newest turn, or of `targetUserId`, into display-ordered blocks of the
 * shared extraction shape (see browseros/extraction.ts). Prose becomes Markdown (rebuilt from the DOM, since Claude's copy output is not reachable), fenced
 * code and tables become their own blocks, and images become `asset` placeholders. Each asset is stamped `data-wab-asset="<id>"` and each table
 * `data-wab-shot="<id>"` (listed in `shots`), so the later byte-transfer and screenshot scripts can find them.
 *
 * DOM facts it relies on (Claude's renderer, observed live):
 * - Prose is every `[data-perf-reply-text]` inside the assistant message (newer pages use `[data-reply-words]` instead), holding plain p/h1-h6/ul/ol/li/blockquote/hr/table/pre elements (headings carry
 *   `aria-level`, not a matching tag level); inline code is `code`, links are `a[href]`.
 * - A code block is `<div data-not-prose><div role="group" aria-label="<localized> python">` with a copy button, a language label div and `pre > code.language-python`;
 *   the language label is also in the code's class. The group's `aria-label` is localized, so only `role="group"` around a `pre` marks it.
 * - Tables are plain `table > thead > tr > th` and `tbody > tr > td` (cell text may sit in a `span`).
 * Text that Claude renders outside `[data-perf-reply-text]` (thinking, tool use, file or artifact cards, banners) is deliberately not read.
 */
export const claudeExtractionScript = markdownExtractionScript({
  locate: locateTurn,
  roots: String.raw`if (!assistant) return result;
  const perf = Array.from(assistant.querySelectorAll('[data-perf-reply-text]'));
  const roots = perf.length ? perf : Array.from(assistant.querySelectorAll('[data-reply-words]'));
  result.text = roots.map(node => node.innerText || '').join('\n\n').replace(/[\uE000-\uF8FF]/g, '').trim();`,
  skip: String.raw`[hidden],[aria-hidden="true"],style,script,svg,button,[role="status"]`,
  blocks: String.raw`pre,[role="group"]`,
  isCode: String.raw`tagOf(el) === 'pre' || (el.matches('[role="group"]') && !!el.querySelector('pre'))`,
  language: String.raw`Array.from(el.querySelectorAll('div')).filter(node => !node.contains(pre) && !node.querySelector('div,pre,button')).map(node => node.textContent.trim()).find(label => /^[\w+#.-]{1,24}$/.test(label)) || null`,
  imageSource: String.raw`/^(blob:|data:|https:\/\/claude\.ai\/)/`,
});
