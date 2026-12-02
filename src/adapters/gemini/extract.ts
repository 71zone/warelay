import { markdownExtractionScript } from '../browseros/markdown-extraction.js';
import { locateTurn } from './dom.js';

/**
 * Page script (BrowserOS evaluateInPage) that converts the reply of the newest turn, or of `targetUserId`, into display-ordered blocks of the shared
 * extraction shape (see browseros/extraction.ts). Prose becomes Markdown (rebuilt from the DOM, since Gemini's copy output is not reachable), fenced code and
 * tables become their own blocks, and images become `asset` placeholders. Each asset is stamped `data-wab-asset="<id>"` and each table `data-wab-shot="<id>"`
 * (listed in `shots`), so the later byte-transfer and screenshot scripts can find them.
 *
 * DOM facts it relies on (Gemini's renderer, observed live):
 * - The reply is `model-response message-content .markdown`: plain p/h1-h6/ul/ol/li/blockquote/hr children whose text sits in spans, plus `response-element`
 *   wrappers around the two widgets.
 * - A table is `response-element > table-block > .table-block > .table-content > table` (thead with th, tbody with td), followed by a footer with icon buttons.
 * - A code block is `response-element > code-block` whose `.code-block-decoration` header holds the language label ("Python") and the copy and download buttons,
 *   and whose code is `pre > code[data-test-id="code-content"]` (highlight spans inside; the text is the code).
 * Text outside `.markdown` (thinking, sources, disclaimers, the action bar) is deliberately not read.
 */
export const geminiExtractionScript = markdownExtractionScript({
  locate: locateTurn,
  roots: String.raw`if (!response) return result;
  const roots = markdown ? [markdown] : [];
  result.text = markdown ? readableText(markdown) : '';`,
  skip: String.raw`[hidden],[aria-hidden="true"],style,script,svg,button,mat-icon,gem-icon-button,[hide-from-message-actions],[role="status"]`,
  blocks: String.raw`pre,code-block`,
  isCode: String.raw`tagOf(el) === 'pre' || tagOf(el) === 'code-block'`,
  language: String.raw`el.querySelector('.code-block-decoration > span')?.textContent?.trim() || null`,
  imageSource: String.raw`/^(blob:|data:|https:\/\/(?:[a-z0-9-]+\.)*(?:google|googleusercontent|gstatic)\.com\/)/`,
});
