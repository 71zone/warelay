import { usageLimitSource } from '../../core/usage-limit.js';
import { insideGuard, revealScript } from '../browseros/scripts.js';

/** Accessible name of ChatGPT's message composer textbox, on the home page and on a project's new-chat landing. */
export const composerName = /Ask|Message|ChatGPT|New chat in/i;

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

/**
 * Page script that counts what the composer currently holds. Each attachment is a tile ([role="button"]) inside [data-composer-attachments]; a tile that is
 * still uploading contains a [role="progressbar"] (its "Uploading <name>" spinner). The Send button stays enabled during an upload, so this is the only
 * reliable readiness signal.
 */
/**
 * Page script used when the interactive snapshot offers no button named Send (a renamed or unlabelled button). It looks for the composer's submit control by
 * structure instead of name: the enabled submit button of the composer form (or one tagged `send-button`) that is not a voice, dictate or attach control.
 * Returns 'clicked', 'disabled' (found, but not enabled yet) or 'missing'. A disabled control is never clicked, so it can never submit twice.
 */
export const sendFallbackScript = String.raw`() => {
  const form = document.querySelector('form[data-type="unified-composer"],form[data-chatgpt-composer],main form') || document.querySelector('form');
  const pool = [...document.querySelectorAll('[data-testid="send-button"],[data-testid*="send"]'), ...(form ? form.querySelectorAll('button[type="submit"]') : [])];
  const button = pool.find(node => node.tagName === 'BUTTON' && !/voice|dictate|attach|add files|model|stop/i.test(node.getAttribute('aria-label') || ''));
  if (!button) return 'missing';
  if (button.disabled || button.getAttribute('aria-disabled') === 'true') return 'disabled';
  button.click();
  return 'clicked';
}`;

export const composerAttachmentsScript = String.raw`() => {
  const root = document.querySelector('[data-composer-attachments]');
  return {
    tiles: root ? (root.querySelectorAll('div.composer-attachment-surface').length || root.querySelectorAll('button[aria-label^="Remove"]').length || root.querySelectorAll('[role="button"]').length) : 0,
    uploading: root ? root.querySelectorAll('[role="progressbar"],[aria-busy="true"]').length : 0,
    error: document.querySelector('[role="alert"]')?.textContent?.trim() || null,
  };
}`;

/** Project pages render a shell first; the composer only exists once the project has hydrated. Returns a BrowserOS script fragment waiting for it, or nothing for other pages. */
export const settleScript = (page: string, url: string): string => /^https:\/\/chatgpt\.com\/g\/g-p-/.test(url) ? `try{await ${page}.waitForSelector('[contenteditable="true"][role="textbox"]',{timeout:15000});}catch{}` : '';

/** BrowserOS script expression over the interactive `snapshot`: true when the page offers the composer. */
export const composerReady = `snapshot.refs.some(ref=>ref.role==='textbox'&&${composerName}.test(ref.name))`;

/** BrowserOS script prelude defining `inside(url)`: true while `url` is a ChatGPT page whose pathname matches `pathPattern` (a pathname regex source from destinationPathPattern). */
const guard = (pathPattern: string): string => insideGuard('chatgpt.com', pathPattern);

/**
 * BrowserOS script that adds local files to the composer through ChatGPT's own "Add photos & files" menu (the agent tab intercepts the native picker),
 * re-checking before each step that the tab is still inside `pathPattern`. It returns once the picker received the files; the upload itself continues
 * in the page, so callers poll composerAttachmentsScript until it settles.
 */
export function uploadScript(pageId: number, pathPattern: string, files: string[]): string {
  const stay = `if(!inside(snap.url)) throw new Error('ChatGPT left the expected destination; nothing attached.');`;
  return `${guard(pathPattern)}const page=browser.page(${pageId}); let snap=await page.snapshot({mode:'interactive'}); ${stay} const add=snap.refs.find(ref=>ref.role==='button' && /^Add files and more$/i.test(ref.name)); if(!add) throw new Error('ChatGPT attachment button unavailable.'); await page.click(add.ref); snap=await page.snapshot({mode:'interactive'}); ${stay} const item=snap.refs.find(ref=>ref.role==='button' && /^Add photos & files/i.test(ref.name)); if(!item) throw new Error('ChatGPT upload option unavailable.'); const chooser=await page.click(item.ref); if(!chooser||!chooser.fileChooserOpen) throw new Error('ChatGPT did not open its file picker.'); await page.upload(null,${JSON.stringify(files)}); return true;`;
}

/**
 * BrowserOS script that fills the composer and presses Send, re-checking before each step that the tab is still inside `pathPattern`
 * so a prompt is never submitted to a page the caller did not choose. With `attachments` > 0 it also requires exactly that many finished
 * uploads in the composer, so a reloaded tab can never send the caption without its files. An empty `text` is not typed (attachments only).
 * Send enables a moment after the text lands, so a click rejected as "disabled" is retried for about 6 seconds (a disabled button never submits).
 */
export function submitScript(pageId: number, pathPattern: string, text: string, attachments: number): string {
  const fill = text ? `await page.fill(editor.ref,${JSON.stringify(text)}); ` : '';
  const staged = attachments > 0 ? `const held=(await page.evaluateInPage(${composerAttachmentsScript})).value; if(held.tiles!==${attachments}||held.uploading>0) throw new Error('Attachments are not ready in the composer; no prompt submitted.'); ` : '';
  return `${guard(pathPattern)}const page=browser.page(${pageId}); const snap=await page.snapshot({mode:'interactive'}); if(!inside(snap.url)) throw new Error('ChatGPT left the expected destination; no prompt submitted.'); const editor=snap.refs.find(ref=>ref.role==='textbox' && ${composerName}.test(ref.name)); if(!editor) throw new Error('ChatGPT composer unavailable; check login.'); ${fill}let filled=await page.snapshot({mode:'interactive'}); if(!inside(filled.url)) throw new Error('ChatGPT left the expected destination; no prompt submitted.'); ${staged}let clicked=false; for(let tries=0;tries<12&&!clicked;tries++){ if(tries>0){ await page.evaluateInPage(()=>new Promise(done=>setTimeout(done,500))); filled=await page.snapshot({mode:'interactive'}); if(!inside(filled.url)) throw new Error('ChatGPT left the expected destination; no prompt submitted.'); } const send=filled.refs.find(ref=>ref.role==='button' && /^(Send|Send message|Send prompt|Send now|Submit)\b/i.test(ref.name)); if(send){ try{ await page.click(send.ref); clicked=true; }catch(error){ if(!/disabled/i.test(String(error&&error.message||error))) throw error; } } else { const found=(await page.evaluateInPage(${sendFallbackScript})).value; if(found==='clicked') clicked=true; } } if(!clicked) throw new Error('ChatGPT Send button not found or stayed disabled; no prompt submitted.'); return {url:(await page.snapshot({mode:'interactive'})).url};`;
}
