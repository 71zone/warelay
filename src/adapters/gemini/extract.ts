import { markdownExtractionScript } from '../browseros/markdown-extraction.js';
import { locateTurn } from './dom.js';

/**
 * Page script (BrowserOS evaluateInPage) that converts the reply of the newest turn, or of `targetUserId`, into display-ordered blocks of the shared
 * extraction shape (see browseros/extraction.ts). Prose becomes Markdown (rebuilt from the DOM, since Gemini's copy output is not reachable), fenced code and
 * tables become their own blocks, and images become `asset` placeholders. Each asset is stamped `data-wab-asset="<id>"` and each table `data-wab-shot="<id>"`
 * (listed in `shots`), so the later byte-transfer and screenshot scripts can find them.
 *
 * DOM facts it relies on (Gemini's two renderers, observed live; see locateTurn):
 * - Newer: plain p/h1-h6/ul/ol/li/blockquote/hr/table children. A code block is `[data-testid="code-block"]` around `[role="region"][aria-label="Python"] pre > code`.
 * - Older: the same children plus `response-element` wrappers around `table-block` and `code-block`, whose `.code-block-decoration` header holds the language label.
 * Text outside the content element (thinking, sources, disclaimers, the action bar) is deliberately not read.
 */
export const geminiExtractionScript = markdownExtractionScript({
  locate: locateTurn,
  roots: String.raw`if (!response) return result;
  const roots = markdown ? [markdown] : [];
  result.text = markdown ? readableText(markdown) : '';`,
  skip: String.raw`[hidden],[aria-hidden="true"],style,script,svg,button,mat-icon,gem-icon-button,[hide-from-message-actions],[data-hide-from-message-actions],[role="status"],[role="toolbar"]`,
  blocks: String.raw`pre,code-block,[data-testid="code-block"]`,
  isCode: String.raw`tagOf(el) === 'pre' || el.matches('code-block,[data-testid="code-block"]')`,
  language: String.raw`(el.querySelector('.code-block-decoration > span')?.textContent || pre.closest('[role="region"]')?.getAttribute('aria-label') || '').trim().replace(/^code.*$/i, '') || null`,
  imageSource: String.raw`/^(blob:|data:|https:\/\/(?:[a-z0-9-]+\.)*(?:google|googleusercontent|gstatic)\.com\/)/`,
});
