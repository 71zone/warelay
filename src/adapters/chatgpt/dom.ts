import { usageLimitSource } from '../../core/usage-limit.js';
import { revealScript } from '../browseros/scripts.js';

/**
 * Page-script prelude shared by the inspection and extraction scripts: finds the newest turn, or the turn of `targetUserId`, and binds
 * `main`, `userId`, `assistantId`, `turn` and `holder` (the container of the turn's last assistant message, null when there is none).
 * A text reply carries the message id on `holder` itself; an image-only reply carries it on the `[data-response-body]` inside `holder`, and may have
 * no assistant heading at all, so the turn's response body stands in for the heading.
 * ChatGPT's app shell keeps the pages a tab navigated through mounted but inactive, each with its own `<main>`; the active page's one is read.
 * Only turns near the viewport are mounted (ChatGPT virtualizes the rest), so a turn far below a long earlier reply can be absent from the page:
 * revealLatestTurnScript brings it back.
 */
export const locateAssistant = String.raw`
  const mains = Array.from(document.querySelectorAll('main'));
  const main = mains.find(node => node.closest('[data-app-shell-active-page="true"]')) || mains.at(-1) || document.body;
  const users = Array.from(main.querySelectorAll('[data-conversation-role="user"]'));
  const user = targetUserId
    ? users.find(node => node.parentElement?.querySelector('[data-chatgpt-search-message-ids]')?.getAttribute('data-chatgpt-search-message-ids')?.split(/\s+/).includes(targetUserId))
    : users.at(-1);
  const userId = user?.parentElement?.querySelector('[data-chatgpt-search-message-ids]')?.getAttribute('data-chatgpt-search-message-ids')?.trim().split(/\s+/)[0] || null;
  const region = user?.closest('[data-content-search-turn-key]');
  const assistant = region ? Array.from(region.querySelectorAll('[data-conversation-role="assistant"]')).at(-1) : null;
  const holder = (assistant || (region ? Array.from(region.querySelectorAll('[data-response-body]')).at(-1) : null))?.parentElement || null;
  const assistantId = (holder?.getAttribute('data-chatgpt-search-message-ids') || holder?.querySelector('[data-chatgpt-search-message-ids]')?.getAttribute('data-chatgpt-search-message-ids'))?.trim().split(/\s+/)[0] || null;
  const turn = holder?.closest('[data-talvt-turn-state]');
`;

/**
 * Page script (BrowserOS evaluateInPage) that reads the newest turn, or the turn of `targetUserId`, from ChatGPT's conversation DOM. It runs every second
 * while a reply is generating, so it stays light. `media` is true when the turn carries a generated image or a downloadable file: such a reply can be
 * complete without any prose, and without the "Copy" button that marks a completed text reply (an image has "Copy image" instead).
 *
 * `limit` is the text of a usage-limit notice (see usageLimitSource), read from three places: alerts, toasts and status regions; the composer's own area (its
 * form without the editor, buttons and attachment tiles, so a typed draft never counts); and, only while waiting for the turn of `targetUserId`, a SHORT
 * assistant turn, because ChatGPT can state the limit as its answer. A long reply that merely discusses limits never counts, and neither does an older turn
 * before anything was submitted (a limit that has since lifted still sits in the history). A limit notice is not an `error`, and a turn that is itself the
 * notice is not a completed reply.
 */
export const chatgptInspectionScript = String.raw`(targetUserId) => {
  ${locateAssistant}
  const body = holder?.querySelector('[data-markdown-text-style="assistant-message"]');
  const replyText = body?.innerText || '';
  const media = !!turn?.querySelector('[data-testid="generated-image-gallery"] img, button[aria-label="Download file"]');
  const busy = !!main.querySelector('button[aria-label="Stop generating"],button[aria-label="Stop streaming"],button[aria-label="Stop"]');
  const completeTurn = turn?.getAttribute('data-talvt-turn-state') === 'complete' && (!!turn.querySelector('button[aria-label="Copy"]') || media);
  const limitPattern = new RegExp(${JSON.stringify(usageLimitSource)}, 'i');
  const noticeOf = (text) => {
    const clean = (text || '').replace(/\s+/g, ' ').trim();
    return clean && clean.length <= 400 && limitPattern.test(clean) ? clean : null;
  };
  let limit = null;
  for (const node of document.querySelectorAll('[role="alert"],[role="status"],[data-testid*="toast"],[data-testid*="limit"]')) {
    limit = noticeOf(node.textContent);
    if (limit) break;
  }
  const form = main.querySelector('form') || document.querySelector('form[data-type="unified-composer"]');
  if (!limit && form) {
    const copy = form.cloneNode(true);
    for (const node of Array.from(copy.querySelectorAll('[contenteditable],textarea,input,button,[data-composer-attachments]'))) node.remove();
    limit = noticeOf(copy.textContent);
  }
  const replyIsNotice = !!targetUserId && replyText.length <= 300 && !!noticeOf(replyText);
  if (!limit && replyIsNotice) limit = noticeOf(replyText);
  const alert = main.querySelector('[role="alert"]')?.textContent?.trim() || null;
  const error = alert && !noticeOf(alert) ? alert : null;
  // The node with the user role is only a hidden "You said:" heading; the message itself is its sibling that carries the message id.
  const asked = user?.parentElement?.querySelector('[data-chatgpt-search-message-ids]');
  return {url:location.href,userId,prompt:asked ? (asked.innerText || '').slice(0, 4000) : null,assistantId,text:replyIsNotice ? '' : replyText,complete:completeTurn && !replyIsNotice,busy,error,limit,media};
}`;

/**
 * Page script (async) that scrolls the conversation to its end until the newest turn, or the turn of `targetUserId`, is mounted, and returns `{ found }`.
 * ChatGPT mounts only the turns around the viewport. A tab that was just navigated sits at the top of the conversation, so after a long earlier reply the
 * turn being generated is mounted while it streams but is dropped from the page the moment it completes: inspection then finds no turn, never sees it
 * complete and the reply is lost. Scrolling mounts turns, which changes the scroll height, so it repeats until the height stops changing.
 */
export const revealLatestTurnScript = revealScript({ locate: locateAssistant, vars: 'main, user', start: "main.querySelector('[data-content-search-turn-key]') || main", found: 'user' });

/** ChatGPT's attachment tiles, best first: the tile surface, then their Remove buttons, then the role an older layout gave them. */
export const attachmentTiles = ['[data-composer-attachments] div.composer-attachment-surface', '[data-composer-attachments] button[aria-label^="Remove"]', '[data-composer-attachments] [role="button"]'];

