import { insideGuard } from './scripts.js';

/**
 * Finding and operating the message composer without any provider's class names, tag names or labels. All three assistants have rebuilt their pages at least once
 * while these held (observed live on ChatGPT, Claude and Gemini): the composer is the one visible multi-line textbox, Send is the submit button of the form around
 * it, and photos go into a file input that takes several files. Each search must end in exactly one element. Otherwise nothing is typed or clicked and the reason
 * is returned, because guessing could send a customer's message to the wrong place.
 */
const findComposer = String.raw`
  const visible = (node) => {
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[inert],[aria-hidden="true"]');
  };
  const only = (nodes) => nodes.length === 1 ? nodes[0] : null;
  const boxes = Array.from(document.querySelectorAll('[role="textbox"],[contenteditable="true"],textarea')).filter(visible)
    .filter((node, index, all) => !all.some(other => other !== node && other.contains(node)));
  // An open canvas or a message being edited adds textboxes of its own; the composer is then the one marked as such, or the one whose form can send.
  const composer = only(boxes) || only(boxes.filter(node => node.matches('[enterkeyhint="send"],#prompt-textarea,[data-testid="chat-input"],[data-test-id="prompt-input"]')))
    || only(boxes.filter(node => node.closest('form')?.querySelector('button[type="submit"],input[type="file"]')));
  let region = composer ? composer.closest('form') : null;
  for (let node = composer; !region && node && node !== document.body; node = node.parentElement) if (node.querySelectorAll('button').length >= 2) region = node;
  const buttons = region ? Array.from(region.querySelectorAll('button:not([aria-haspopup])')).filter(visible) : [];
  const testIdOf = (node) => node.getAttribute('data-testid') || node.getAttribute('data-test-id') || '';
  const send = only(buttons.filter(node => node.getAttribute('type') === 'submit')) || only(buttons.filter(node => /\bsend\b/i.test(testIdOf(node))))
    || only(buttons.filter(node => /^(send|submit)\b/i.test(node.getAttribute('aria-label') || '')));
  const missing = !composer ? (boxes.length ? 'it shows ' + boxes.length + ' text boxes and none is clearly the message box' : 'it shows no message box') : !region ? 'the message box has no buttons' : null;
`;

/** Page-script prelude defining `attachments()`: how many files the composer holds, how many are still uploading and whether one failed. `tiles` are provider selectors, best first. */
const countAttachments = (tiles: readonly string[]): string => String.raw`
  const attachments = () => {
    const images = region ? Array.from(region.querySelectorAll('img')).filter(node => !composer.contains(node) && node.getBoundingClientRect().width >= 16).length : 0;
    return {
      tiles: ${JSON.stringify(tiles)}.map(selector => document.querySelectorAll(selector).length).find(Boolean) || images,
      uploading: region ? region.querySelectorAll('[role="progressbar"],[aria-busy="true"],progress').length : 0,
      failed: !!region && !!region.querySelector('[data-state="failed"]'),
    };
  };
`;

/**
 * Page script: `{ missing, label }`, where `missing` says why the page offers no usable composer (null when it does) and `label` is the composer's accessible
 * name. It also marks the composer with `data-warelay-composer`, so it can be typed in without searching for it again.
 */
export const composerScript = String.raw`() => {
  ${findComposer}
  for (const node of document.querySelectorAll('[data-warelay-composer]')) if (node !== composer) node.removeAttribute('data-warelay-composer');
  if (composer) composer.setAttribute('data-warelay-composer', '');
  return { missing, label: composer ? composer.getAttribute('aria-label') : null };
}`;

/** BrowserOS script fragment that waits up to about 12 seconds for `page` to show the composer, which a loaded page draws late, and declares `composer`, the last {@link composerScript} result. */
export const awaitComposer = `const sleep=()=>page.evaluateInPage(()=>new Promise(done=>setTimeout(done,500)));let composer=(await page.evaluateInPage(${composerScript})).value;for(let tries=0;tries<24&&composer.missing;tries++){await sleep();composer=(await page.evaluateInPage(${composerScript})).value;}`;

/** Page script counting what the composer holds. A tile appears as soon as a file is chosen, so readiness also needs `uploading` to be 0. */
export const attachmentsScript = (tiles: readonly string[]): string => String.raw`() => {
  ${findComposer}
  ${countAttachments(tiles)}
  const alert = Array.from(document.querySelectorAll('[role="alert"]')).map(node => (node.textContent || '').trim()).find(Boolean);
  return { ...attachments(), error: alert || null };
}`;

/** The pages a script may act on: `pathPattern` is a pathname regex source and `flags` its flags. */
export interface Scope { name: string; host: string; pathPattern: string; flags?: string }

const guard = (scope: Scope): string => insideGuard(scope.host, scope.pathPattern, scope.flags);

/**
 * Declares `type(text)`, which replaces the composer's text, or undefined when the composer cannot be typed in; needs `composer` from {@link composerScript}.
 * The marked element is used wherever the server can address it, because a snapshot can leave the composer out (observed live on a long ChatGPT conversation).
 * Older servers only fill snapshot refs.
 */
const declareType = `let type;if(page.fillSelector) type=async text=>{await page.evaluateInPage(${composerScript});await page.fillSelector('[data-warelay-composer]',text);};else{const squash=text=>(text||'').replace(/\\s+/g,' ').trim();const editors=(await page.snapshot({mode:'interactive'})).refs.filter(ref=>ref.role==='textbox');const named=editors.filter(ref=>squash(ref.name)===squash(composer.label));const editor=editors.length===1?editors[0]:named.length===1?named[0]:undefined;if(editor) type=text=>page.fill(editor.ref,text);}`;

/**
 * BrowserOS script that puts `files` in the page's own file input, which is what its file picker would do and needs neither a menu nor the native dialog. It
 * returns `{ problem }`, null once the input has the files; the upload itself continues in the page, so callers poll {@link attachmentsScript} until it settles.
 */
export function uploadScript(pageId: number, scope: Scope, files: string[]): string {
  const pick = String.raw`() => {
    ${guard(scope)}
    if (!inside(location.href)) return 'the tab left the expected page';
    ${findComposer}
    if (missing) return missing;
    for (const node of document.querySelectorAll('[data-warelay-upload]')) node.removeAttribute('data-warelay-upload');
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter(node => !node.disabled && !node.hasAttribute('capture') && (!node.accept || /image|\*\/\*/.test(node.accept)))
      .sort((a, b) => Number(region.contains(b)) - Number(region.contains(a)));
    const input = inputs.find(node => node.multiple && !node.accept) || inputs.find(node => node.multiple) || inputs[0];
    if (!input) return 'it offers no way to attach a file';
    input.setAttribute('data-warelay-upload', '');
    return null;
  }`;
  return `const page=browser.page(${pageId});const problem=(await page.evaluateInPage(${pick})).value;if(problem) return {problem};const doc=await page.cdp('DOM.getDocument',JSON.stringify({depth:0}));const input=await page.cdp('DOM.querySelector',JSON.stringify({nodeId:doc.root.nodeId,selector:'[data-warelay-upload]'}));if(!input.nodeId) return {problem:'its file input disappeared'};await page.cdp('DOM.setFileInputFiles',JSON.stringify({nodeId:input.nodeId,files:${JSON.stringify(files)}}));return {problem:null};`;
}

/**
 * BrowserOS script that fills the composer and presses Send. The address, the typed text, the finished uploads (exactly `attachments` of them) and the single
 * enabled Send button are all checked in the same page task that clicks, so nothing can change in between. It returns `{ sent: true, url }` (`url` null when the
 * page was already moving on), or `{ sent: false, reason }` when Send was provably not pressed. An empty `text` is not typed (attachments only).
 */
export function submitScript(pageId: number, scope: Scope, text: string, attachments: number, tiles: readonly string[]): string {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const press = String.raw`() => {
    ${guard(scope)}
    if (!inside(location.href)) return { state: 'stop', reason: 'the tab left the expected page' };
    ${findComposer}
    ${countAttachments(tiles)}
    if (missing) return { state: 'wait', reason: missing };
    const held = attachments();
    const typed = ((composer.value || composer.innerText || '').match(/\p{L}/gu) || []).length;
    // The page may restyle what was typed or turn a very long text into a file, so this only catches a text that did not arrive.
    if (typed * 2 < ${letters} && held.tiles <= ${attachments}) return { state: 'wait', reason: 'the message did not appear in its message box' };
    if (${attachments} > 0 && (held.tiles !== ${attachments} || held.uploading > 0 || held.failed)) return { state: 'wait', reason: 'the attachments are not ready' };
    if (!send) return { state: 'wait', reason: 'its Send button was not found' };
    if (send.disabled || send.getAttribute('aria-disabled') === 'true') return { state: 'wait', reason: 'its Send button stayed disabled' };
    setTimeout(() => send.click(), 0);
    return { state: 'sent' };
  }`;
  const fill = text ? `${declareType}if(!type) return {sent:false,reason:'its message box cannot be typed in'};await type(${JSON.stringify(text)});` : '';
  return `const page=browser.page(${pageId});${awaitComposer}if(composer.missing) return {sent:false,reason:composer.missing};${fill}let pressed;for(let tries=0;tries<20;tries++){if(tries)await sleep();pressed=(await page.evaluateInPage(${press})).value;if(pressed.state!=='wait') break;}if(pressed.state!=='sent') return {sent:false,reason:pressed.reason};try{await sleep();return {sent:true,url:(await page.evaluateInPage(()=>location.href)).value};}catch{return {sent:true,url:null};}`;
}

/** BrowserOS script for the page check: types a letter, looks for a working Send button and a file input, clears the box again and returns `{ problem }`. Nothing is sent. */
export function probeScript(pageId: number): string {
  const look = String.raw`() => {
    ${findComposer}
    if (missing) return missing;
    if (!send) return 'its Send button was not found';
    if (send.disabled || send.getAttribute('aria-disabled') === 'true') return 'its Send button stayed disabled';
    return document.querySelector('input[type="file"]') ? null : 'it offers no way to attach a file';
  }`;
  return `const page=browser.page(${pageId});${awaitComposer}if(composer.missing) return {problem:composer.missing};${declareType}if(!type) return {problem:'its message box cannot be typed in'};await type('a');let problem;for(let tries=0;tries<10;tries++){await sleep();problem=(await page.evaluateInPage(${look})).value;if(!problem) break;}await type('');return {problem};`;
}

/**
 * Page script that takes one file left by an earlier attempt out of the composer and returns whether it found one. Pages name that button "<Remove> <file>" in the
 * account's language, and warelay's own file names hold no spaces, which tells it from the tile itself and from other buttons such as "Edit image".
 */
export const removeAttachmentScript = String.raw`() => {
  ${findComposer}
  const remove = buttons.find(node => node.hasAttribute('data-cds-attachment-remove') || /^\p{L}[\p{L} ]* [\w().-]+\.\w{2,5}$/u.test((node.getAttribute('aria-label') || '').normalize('NFC')));
  if (remove) remove.click();
  return !!remove;
}`;
