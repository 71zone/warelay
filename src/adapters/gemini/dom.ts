import { usageLimitSource } from '../../core/usage-limit.js';
import { revealScript } from '../browseros/scripts.js';

/**
 * Page-script prelude shared by the inspection, extraction and reveal scripts: finds the newest turn, or the turn of `targetUserId`, and binds `turns`, `turn`
 * (one exchange), `userId`, `asked` (its prompt), `response` (its reply, null while there is none), `markdown` (the reply's content) and `readableText(node)`.
 * Gemini serves two pages (both observed live), and the newer one is tried first:
 * - Newer: an exchange is the parent of `section[data-test-id="user-query"]` and `section[data-test-id="model-response"]`. Its 16-character hex id is on the reply's
 *   content, `[data-model-response-turn-id="r_<id>"]`, and often, but not always, already on the exchange while the model is still thinking. The thinking card and
 *   the action bar are outside the content. Class names are generated.
 * - Older: an exchange is a `.conversation-container` holding `user-query` and `model-response`. Its `id` and the reply only exist once the reply starts streaming, so
 *   a turn is identified by its prompt's ordinal, the `user-query-content-<n>` id, which exists from the first moment. The content is `message-content .markdown`.
 * - Gemini renders only the newest turns of a long chat and loads older ones when scrolled up.
 * - Icon buttons carry ligature text (`more_horiz`), so plain text is rebuilt from the DOM instead of read from innerText.
 */
export const locateTurn = String.raw`
  const asks = Array.from(document.querySelectorAll('[data-test-id="user-query"]'));
  const turns = asks.length ? asks.map(node => node.parentElement) : Array.from(document.querySelectorAll('.conversation-container'));
  const ordinalOf = (node) => {
    if (asks.length) {
      const named = node.querySelector('[data-model-response-turn-id]');
      return named ? named.getAttribute('data-model-response-turn-id').replace(/^r_/, '') : /^[0-9a-f]{16}$/.test(node.id) ? node.id : null;
    }
    const prompt = node.querySelector('[id^="user-query-content-"]');
    const match = prompt ? /^user-query-content-(\d+)$/.exec(prompt.id) : null;
    return match ? 'q' + match[1] : null;
  };
  const turn = (targetUserId ? turns.find(node => ordinalOf(node) === targetUserId) : turns.at(-1)) || null;
  const userId = turn ? ordinalOf(turn) : null;
  const asked = turn ? turn.querySelector('[data-testid="user-prompt-content"]') || turn.querySelector('[data-test-id="user-query"],user-query') : null;
  const response = turn ? turn.querySelector('[data-test-id="model-response"],model-response') : null;
  const markdown = response ? response.querySelector('[data-model-response-turn-id],message-content .markdown') : null;
  const SKIP_TEXT = 'style,script,svg,button,mat-icon,gem-icon,gem-icon-button,[hide-from-message-actions],[data-hide-from-message-actions],.code-block-decoration,[data-suppress-highlight-to-ask],[data-testid="chat-thought-card"],[role="toolbar"],[aria-hidden="true"],[hidden]';
  const BLOCK_TEXT = /^(p|div|li|ul|ol|h[1-6]|blockquote|pre|table|thead|tbody|tr|hr|br|response-element|table-block|code-block)$/;
  const textOf = (node) => {
    if (node.nodeType === 3) return node.textContent.replace(/\s+/g, ' ');
    if (node.nodeType !== 1 || node.matches(SKIP_TEXT)) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'pre') return '\n' + node.textContent.replace(/\n+$/, '').replace(/\n/g, '\u0001').replace(/ /g, '\u0002').replace(/\t/g, '\u0003') + '\n';
    const inner = Array.from(node.childNodes).map(textOf).join(tag === 'tr' ? '\t' : '');
    return BLOCK_TEXT.test(tag) ? '\n' + inner + '\n' : inner;
  };
  // Code keeps its own line breaks and indentation: they travel as control characters while the surrounding whitespace is tidied.
  const readableText = (node) => textOf(node).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n').replace(/[\uE000-\uF8FF]/g, '').replace(/\u0001/g, '\n').replace(/\u0002/g, ' ').replace(/\u0003/g, '\t').trim();
`;

/**
 * Page script (BrowserOS evaluateInPage) that reads the newest turn, or the turn of `targetUserId`, from Gemini's conversation DOM. It runs every second while a
 * reply generates, so it stays light.
 * - Newer page: the reply's `data-turn-status` is `streaming` until it is `settled`. Older page: generation is on while the send button is in its stop state
 *   (`input-area-v2 .send-button.stop`) or the reply's `.markdown` is `aria-busy="true"`, and a finished reply has `message-actions` under it.
 * - `limit` is the text of a usage-limit notice (see usageLimitSource) from alerts, status regions, snackbars, banners, the composer's own area (without its editor
 *   and buttons, so a typed draft never counts) and the disclaimers of the turn being waited on, plus a SHORT reply of that turn. Notices inside the conversation
 *   only count for the turn being waited on, because an older turn's notice can outlive the limit it reported. A limit notice is not an `error`, and a turn
 *   that is itself the notice is not a completed reply.
 */
export const geminiInspectionScript = String.raw`(targetUserId) => {
  ${locateTurn}
  const text = markdown ? readableText(markdown) : '';
  const status = response ? response.getAttribute('data-turn-status') : null;
  const stopping = !!document.querySelector('input-area-v2 .send-button.stop');
  const busy = stopping || status === 'streaming' || (!!markdown && markdown.getAttribute('aria-busy') === 'true');
  const finished = !!markdown && !busy && (status !== null || !!response.querySelector('message-actions,[role="toolbar"]'));
  const media = !!markdown && !!(markdown.closest('model-response-content') || markdown).querySelector('img');
  const limitPattern = new RegExp(${JSON.stringify(usageLimitSource)}, 'i');
  const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();
  const noticeOf = (value) => { const v = clean(value); return v && v.length <= 400 && limitPattern.test(v) ? v : null; };
  const relevant = (node) => {
    if (node.closest('rich-textarea,[role="textbox"]')) return false;
    return !turns.some(other => other.contains(node)) || (!!targetUserId && !!turn && turn.contains(node));
  };
  const textsOf = (selector) => Array.from(document.querySelectorAll(selector)).filter(relevant).map(node => clean(node.textContent)).filter(value => value && value.length <= 400);
  let limit = textsOf('[role="alert"],[role="status"],snack-bar-container,mat-snack-bar-container,simple-snack-bar,chat-app-banners,chat-app-announcement-banners,model-response-disclaimers').map(noticeOf).find(Boolean) || null;
  const composer = document.querySelector('input-container') || document.querySelector('[role="textbox"]')?.closest('form');
  if (!limit && composer) {
    const copy = composer.cloneNode(true);
    for (const node of Array.from(copy.querySelectorAll('rich-textarea,[contenteditable],textarea,input,button,uploader-file-preview-container'))) node.remove();
    limit = noticeOf(copy.textContent);
  }
  const replyIsNotice = !!targetUserId && text.length <= 300 && !!noticeOf(text);
  if (!limit && replyIsNotice) limit = noticeOf(text);
  const error = textsOf('[role="alert"],snack-bar-container,mat-snack-bar-container,simple-snack-bar').find(value => !noticeOf(value)) || null;
  return {url:location.href,userId,prompt:asked ? (asked.innerText || '').slice(0, 4000) : null,assistantId:response ? (response.querySelector('[data-model-response-turn-id]')?.getAttribute('data-model-response-turn-id') || (markdown && markdown.id) || turn.id || 'pending') : null,text:replyIsNotice ? '' : text,complete:finished && !replyIsNotice,busy,error,limit,media};
}`;

/**
 * Page script (async) that scrolls the conversation to its end until the newest turn, or the turn of `targetUserId`, is mounted, and returns `{ found }`.
 * Gemini mounts the newest turns first and loads older ones upward, so this is a cheap safety net: it repeats until the scroll height stops changing.
 */
export const revealLatestTurnScript = revealScript({ locate: locateTurn, vars: 'turns, turn', start: "turns.at(-1) || document.body", found: 'turn' });

/** Gemini's attachment tiles, newer page first. */
export const attachmentTiles = ['[data-test-id="attachment-tile"]', 'uploader-file-preview'];

/**
 * Page script returning the email address of the signed-in Google account, or null. The account switcher is a link or button whose aria-label ends in the address
 * in parentheses ("Google Account: Name (name@gmail.com)"); the label text is localized, the address is not, so any aria-label holding one is taken.
 */
export const identityScript = String.raw`() => {
  for (const node of document.querySelectorAll('[aria-label*="@"]')) {
    const match = /[^\s()<>,;:]+@[^\s()<>,;:]+\.[^\s()<>,;:]+/.exec(node.getAttribute('aria-label') || '');
    if (match) return match[0];
  }
  return null;
}`;
