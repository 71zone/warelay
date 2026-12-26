import { usageLimitSource } from '../../core/usage-limit.js';
import { revealScript } from '../browseros/scripts.js';

/**
 * Source of the pattern the page scripts use to recognise a Claude usage-limit notice: the shared English patterns, Claude's generic "limit reached" headlines
 * ("Usage limit reached", "5-hour limit reached", "Weekly limit reached", "<model> limit reached", "Monthly spend limit reached", "Out of free messages until ...")
 * and the Vietnamese catalog of an account whose interface language is Vietnamese ("Đã đạt giới hạn sử dụng", "Bạn đã đạt đến giới hạn hằng tuần",
 * "Đã hết tin nhắn miễn phí cho đến ...", "Giới hạn 5 giờ của bạn sẽ được đặt lại ..."). Claude localizes every label, so wording is the only signal for this one.
 * "Sắp đạt giới hạn" / "Gần đạt giới hạn" (approaching) and "Dự kiến đạt giới hạn" (projected) are warnings, not limits.
 */
export const claudeLimitSource = String.raw`${usageLimitSource}|\blimit reached\b|(?<!(?:sắp|gần|kiến) )đạt(?: đến)? giới hạn|hết tin nhắn miễn phí|giới hạn[^.\n]{0,40}đặt lại`;

/** Page-script prelude: a Claude user turn id is the uuid at the end of the `id` of its `[data-testid="user-message"]` (`_r_6o_<uuid>`); the reply's `data-turn-key` starts with it. */
const TURN_ID = String.raw`/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i`;

/**
 * Page-script prelude shared by the inspection, extraction and reveal scripts: finds the newest user turn, or the turn of `targetUserId`, and binds `list`
 * (the transcript), `userId`, `row` (the turn's transcript row), and `assistant` (its `[data-testid="assistant-message"]`, null while there is none).
 * Claude renders the transcript as sibling rows (`[data-testid="transcript-row"]`, human then assistant) and keeps mounted only the rows near the viewport
 * (it virtualizes the rest), so a turn far from the viewport can be absent: revealLatestTurnScript brings it back. An assistant message is matched to its
 * user turn by its `data-turn-key` (`<user uuid>-hub-reply`), falling back to the next row.
 */
export const locateTurn = String.raw`
  const list = Array.from(document.querySelectorAll('[data-testid="transcript-list"]')).at(-1) || document;
  const uuidOf = (node) => (${TURN_ID}.exec(node.id || '') || [])[0] || null;
  const turnKeyOf = (node) => (node.getAttribute('data-turn-key') || '').replace(/-hub-reply$/, '');
  const users = Array.from(list.querySelectorAll('[data-testid="user-message"]'));
  const assistants = Array.from(list.querySelectorAll('[data-testid="assistant-message"]'));
  let user = targetUserId ? users.find(node => uuidOf(node) === targetUserId) : users.at(-1);
  let assistant = targetUserId ? assistants.find(node => turnKeyOf(node) === targetUserId) || null : null;
  if (!user && assistant) {
    const assistantRow = assistant.closest('[data-testid="transcript-row"]');
    for (let sibling = assistantRow && assistantRow.previousElementSibling; sibling && !user; sibling = sibling.previousElementSibling) user = sibling.querySelector('[data-testid="user-message"]');
  }
  let row = user ? user.closest('[data-testid="transcript-row"]') : null;
  if (!assistant && user) {
    const userKey = uuidOf(user);
    assistant = userKey ? assistants.find(node => (node.getAttribute('data-turn-key') || '').startsWith(userKey)) || null : null;
  }
  if (!assistant && row) {
    for (let sibling = row.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
      if (sibling.matches('[data-testid="transcript-row"]')) { assistant = sibling.querySelector('[data-testid="assistant-message"]'); break; }
    }
  }
  const userId = (user && uuidOf(user)) || (assistant ? turnKeyOf(assistant) || null : null);
`;

/**
 * Page script (BrowserOS evaluateInPage) that reads the newest turn, or the turn of `targetUserId`, from Claude's conversation DOM. It runs every second
 * while a reply generates, so it stays light. DOM facts (observed live):
 * - The reply's prose is every `[data-perf-reply-text]` inside the assistant message; the message's own text starts with a screen-reader heading
 *   ("Claude responded: ..."), so its innerText is not used.
 * - `data-is-streaming` on the assistant message is "true" while it generates and "false" once finished; the composer shows `chat-input-stop` instead of the
 *   send button during a generation. The message actions toolbar exists even while streaming, so it is only a fallback.
 * - Notices live in the composer area (`hub-composer-notices`, dock groups and cards), as alerts/status regions, and as `message-warning` banners under a reply.
 *   Labels are localized (the account's language), so only test ids, attributes and roles are used for structure.
 *
 * `limit` is the text of a usage-limit notice (see claudeLimitSource). Notices inside the transcript are only read for the turn being waited on
 * (`targetUserId`): an older turn's banner can outlive the limit it reported. Text about the conversation's length is not a usage limit. A limit notice is not
 * an `error`.
 */
export const claudeInspectionScript = String.raw`(targetUserId) => {
  ${locateTurn}
  const replyNodes = (selector) => assistant ? Array.from(assistant.querySelectorAll(selector)) : [];
  const replies = replyNodes('[data-perf-reply-text]').length ? replyNodes('[data-perf-reply-text]') : replyNodes('[data-reply-words]');
  const text = replies.map(node => node.innerText || '').join('\n\n').replace(/[\uE000-\uF8FF]/g, '').trim();
  const media = replies.some(node => !!node.querySelector('img'));
  const stopping = !!document.querySelector('[data-testid="chat-input-stop"]');
  const flag = assistant ? assistant.getAttribute('data-is-streaming') : null;
  const busy = stopping || flag === 'true';
  const complete = !!assistant && !stopping && (flag === 'false' || (flag === null && !!assistant.querySelector('[data-testid="message-actions"]')));
  const limitPattern = new RegExp(${JSON.stringify(claudeLimitSource)}, 'i');
  const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();
  const relevant = (node) => {
    if (node.closest('[data-perf-reply-text],[data-reply-words],[data-testid="chat-input"]')) return false;
    return !node.closest('[data-testid="transcript-list"]') || (!!targetUserId && !!assistant && assistant.contains(node));
  };
  const textsOf = (selector) => Array.from(document.querySelectorAll(selector)).filter(relevant).map(node => clean(node.textContent)).filter(value => value && value.length <= 400);
  const isLimit = (value) => limitPattern.test(value) && !/length|độ dài/i.test(value);
  const limit = textsOf('[data-testid="hub-composer-notices"],[data-cds-dock-group],[data-cds-dock-card],[data-testid="message-warning"],[role="alert"],[role="status"]').find(isLimit) || null;
  const error = textsOf('[role="alert"],[data-testid="hub-turn-failure-announcer"],[data-testid="failed-send-status-region"]').find(value => !isLimit(value)) || null;
  return {url:location.href,userId,prompt:user ? (user.innerText || '').slice(0, 4000) : null,assistantId:assistant ? (assistant.getAttribute('data-turn-key') || assistant.id || null) : null,text,complete,busy,error,limit,media};
}`;

/**
 * Page script (async) that scrolls the conversation to its end until the newest turn, or the turn of `targetUserId`, is mounted, and returns `{ found }`.
 * Claude mounts only the rows around the viewport, so a tab that was just navigated can lack the turn being generated. Scrolling mounts rows, which changes
 * the scroll height, so it repeats until the height stops changing.
 */
export const revealLatestTurnScript = revealScript({ locate: locateTurn, vars: 'list, user', start: "list === document ? document.body : list", found: 'user' });

/** Claude's attachment tiles. A draft outlives a page load, so a file left by an earlier attempt shows up here too. */
export const attachmentTiles = ['[data-testid="file-thumbnail"]'];

