import { locateAssistant } from './dom.js';

// The reader's result shape is shared by every provider (see browseros/extraction.ts); this export keeps the established import path for ChatGPT's tests.
export { extraction, type Extraction } from '../browseros/extraction.js';

/**
 * Page script (BrowserOS evaluateInPage) that converts the assistant message of the newest turn, or of `targetUserId`, into display-ordered blocks.
 * It is separate from the inspection poll because it walks the whole message. Prose becomes Markdown (rebuilt from the DOM, since ChatGPT's own
 * "copy" output is not reachable), fenced code and tables become their own blocks, writing cards become `draft` blocks, and generated images and
 * downloadable files become `asset` blocks.
 * Each asset element is stamped with `data-wab-asset="<id>"` so the later byte-transfer scripts can find it. Each table, and each card of rows, is
 * stamped with `data-wab-shot="<id>"` and listed in `shots` so the adapter can screenshot it (see shots.ts) when it is too big for text.
 *
 * DOM facts it relies on (ChatGPT's DIL renderer, observed live):
 * - Prose sits in `[data-markdown-text-style="assistant-message"] [data-dil-response]` as plain p/h1-h6/ul/ol/blockquote/table elements with
 *   `data-d-*` attributes; list items wrap their paragraph and nested lists in two divs; tables have no thead (the header row is all `th`).
 * - A code block is `[data-client-defined-widget="code_block"]` whose header (`[data-markdown-copy="exclude"] .truncate`) shows the language label.
 *   Runnable languages use a CodeMirror editor that only renders the visible lines, so the full text is read from its EditorView
 *   (`.cm-content` -> `cmTile.view` or `cmView.view`); other blocks are a plain `pre > code`.
 * - Links carry `?utm_source=chatgpt.com`; `sandbox:` files are `span[role="link"]` inline plus a card (outside the prose) with a "Download file" button.
 * - A generated image is `[data-testid="generated-image-gallery"] img` with a `blob:` source, outside the prose.
 * - A writing card (an email or message draft the user would copy and send) is `[data-client-defined-widget="writing_block"]` around a
 *   `[data-testid="chatgpt-writing-block"]` surface with `data-writing-block-variant` ("chat_message", "email", ...), a `header` (label such as
 *   "Writing", or the subject line for an email, plus Copy / Open editor / Send buttons), and the draft as a ProseMirror editor (p, ul, strong, em,
 *   br). The surface also carries ChatGPT's own Markdown copy text in `data-markdown-copy-text`. Prose around the card is a sibling of the widget.
 * - A card of rows (the STAR framework: a letter, a bold title and a description per row) is a `[data-d-component="box"][data-d-has-border]` whose direct
 *   children are `[data-d-component="row"]` (each holding two boxes: the letter, then the text) separated by dividers; it has no table markup. A table sits in
 *   a `[data-d-component="table"]` frame that can be much wider than the table itself, so the screenshot targets the `table` element.
 * - A widget is any other bordered box that holds a button or an icon (`svg[data-d-component="icon"]`): a step strip (a `grid` of icon, number and label per
 *   `grid-item`, a divider, then one `Label: description` paragraph per step) or a flashcard (a `row` with a small-caps label and an "N of M" counter, a `title` heading
 *   with the question, and a `row` of "Show sample answer" and previous/next buttons). Only the visible slide of a flashcard exists in the page, and the answer
 *   only appears after its button is pressed, which the reader never does. The widget is stamped for a screenshot and read as clean text lines.
 */
export const chatgptExtractionScript = String.raw`(targetUserId) => {
  ${locateAssistant}
  const result = { url: location.href, text: '', blocks: [], assets: [], shots: [] };
  if (!holder) return result;
  const prose = holder.querySelector('[data-markdown-text-style="assistant-message"]');
  result.text = prose?.innerText || '';
  // An image and the sentence about it are separate response bodies of one assistant turn, so every body of the turn is read in order.
  const roots = turn ? Array.from(turn.querySelectorAll('[data-response-body]')) : [];
  if (!roots.length && prose) roots.push(prose);
  if (!roots.length) return result;

  const TICK = String.fromCharCode(96);
  const SKIP = '[hidden],[aria-hidden="true"],[data-markdown-copy="exclude"],style,script,svg,button:not([aria-label="Download file"]),aside,[role="alert"]';
  const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
  // Containers a browser lays out as separate lines. Without this, the rows of an unknown widget (a form's labelled fields, a card's rows) run together into one paragraph.
  const LINES = /^(div|section|article|form|fieldset|label|figure|figcaption|dl|dt|dd|details|summary|header|footer|nav|address)$/;
  const BREAK = String.fromCharCode(1);
  const BREAKS = new RegExp(' *' + BREAK + '[ ' + BREAK + ']*', 'g');
  const CODE = '[data-client-defined-widget="code_block"],[data-code-block],pre';
  const CARD = '[data-client-defined-widget="writing_block"],[data-testid="chatgpt-writing-block"],[data-oai-writing-block-surface]';
  const BLOCKS = 'p,ul,ol,table,blockquote,hr,' + HEADINGS.join(',') + ',' + CODE + ',' + CARD + ',[data-testid="generated-image-gallery"],button[aria-label="Download file"],img';
  const collapse = (text) => text.replace(/\s+/g, ' ');
  const tagOf = (el) => el.tagName.toLowerCase();

  const cleanUrl = (href) => {
    try {
      const url = new URL(href, location.href);
      if (!/^(https?:|mailto:|tel:)$/.test(url.protocol)) return null;
      if (url.searchParams.get('utm_source') === 'chatgpt.com') url.searchParams.delete('utm_source');
      return url.href;
    } catch { return null; }
  };
  const wrap = (text, mark) => {
    const parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
    return parts[2] ? parts[1] + mark + parts[2] + mark + parts[3] : text;
  };
  const inline = (node, marks) => {
    if (node.nodeType === 3) return collapse(node.textContent);
    if (node.nodeType !== 1 || node.matches(SKIP)) return '';
    const tag = tagOf(node);
    if (tag === 'br') return '\n';
    if (tag === 'img') return '';
    if (tag === 'input') return node.type === 'checkbox' ? (node.checked ? '[x] ' : '[ ] ') : '';
    if (node.classList.contains('katex')) {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
      return tex ? '$' + tex + '$' : collapse(node.textContent);
    }
    if (tag === 'code') {
      const code = node.textContent;
      const fence = code.includes(TICK) ? TICK + TICK : TICK;
      return code ? fence + code + fence : '';
    }
    const inner = () => Array.from(node.childNodes).map(child => inline(child, marks)).join('');
    if (tag === 'strong' || tag === 'b') return marks ? wrap(inner(), '**') : inner();
    if (tag === 'em' || tag === 'i') return marks ? wrap(inner(), '*') : inner();
    if (tag === 'del' || tag === 's') return marks ? wrap(inner(), '~~') : inner();
    if (tag === 'a') {
      const text = inner().trim();
      const href = cleanUrl(node.getAttribute('href') || '');
      if (!href) return text;
      return text && text !== href ? '[' + text + '](' + href + ')' : href;
    }
    if (LINES.test(tag)) {
      const body = inner();
      return body.trim() ? BREAK + body + BREAK : '';
    }
    return inner();
  };
  const paragraph = (nodes, marks) => nodes.map(node => inline(node, marks)).join('').replace(BREAKS, '\n').replace(/ *\n */g, '\n').trim();

  const plain = (node) => {
    if (node.nodeType === 3) return collapse(node.textContent);
    if (node.nodeType !== 1 || node.matches(SKIP)) return '';
    const inner = Array.from(node.childNodes).map(plain).join('');
    return /^(br|p|li|div)$/.test(tagOf(node)) ? ' ' + inner + ' ' : inner;
  };

  const blocks = [];
  let pending = [];
  let quote = '';
  // A writing card's body is collected as its own draft block: while drafting is set, flush() labels the pending Markdown as a draft instead of prose.
  let drafting = false;
  let draftTitle = '';
  const addMarkdown = (text) => {
    if (!text.trim()) return;
    pending.push(quote ? text.split('\n').map(line => (quote + line).trimEnd()).join('\n') : text);
  };
  const flush = () => {
    if (pending.length) {
      const text = pending.join('\n\n');
      if (!drafting) blocks.push({ type: 'markdown', text });
      else if (draftTitle) { blocks.push({ type: 'draft', title: draftTitle, text }); draftTitle = ''; }
      else blocks.push({ type: 'draft', text });
    }
    pending = [];
  };
  const addBlock = (block) => { flush(); blocks.push(block); };

  // Header label of a card ("Writing"); for an email card it is the subject line. Copy and edit buttons carry no text, the send button does.
  const cardTitle = (card) => {
    const head = card.querySelector('header');
    if (!head) return '';
    const copy = head.cloneNode(true);
    for (const node of Array.from(copy.querySelectorAll('button,fieldset,svg'))) node.remove();
    return collapse(copy.textContent).trim();
  };

  const codeBlock = (el) => {
    const widget = el.matches('[data-code-block]') ? el : (el.querySelector('[data-code-block]') || el);
    const editor = widget.querySelector('.cm-content');
    let code = null;
    if (editor) {
      try {
        const view = (editor.cmTile && editor.cmTile.view) || (editor.cmView && editor.cmView.view);
        if (view && view.state && view.state.doc) code = view.state.doc.toString();
      } catch { code = null; }
      if (code === null) code = Array.from(editor.querySelectorAll('.cm-line')).map(line => line.textContent).join('\n');
    } else {
      const pre = widget.matches('pre') ? widget : widget.querySelector('pre');
      code = ((pre && pre.querySelector('code')) || pre || widget).textContent;
    }
    let language = (editor && editor.getAttribute('data-language')) || widget.querySelector('[data-markdown-copy="exclude"] .truncate')?.textContent?.trim() || null;
    if (!language) language = (/language-([\w+#.-]+)/.exec(widget.querySelector('code')?.className || '') || [])[1] || null;
    language = language ? language.toLowerCase() : null;
    if (language && /^(plain ?text|text|txt)$/.test(language)) language = null;
    return { type: 'code', language, code: code.replace(/\n+$/, '') };
  };

  const tableBlock = (table) => {
    const rows = Array.from(table.querySelectorAll('tr')).filter(row => row.closest('table') === table)
      .map(row => Array.from(row.children).filter(cell => /^(th|td)$/.test(tagOf(cell))).map(cell => collapse(plain(cell)).trim()))
      .filter(row => row.length > 0);
    if (!rows.length) return null;
    const width = Math.max(...rows.map(row => row.length));
    const padded = rows.map(row => row.concat(Array(width - row.length).fill('')));
    return { type: 'table', header: padded[0], rows: padded.slice(1) };
  };

  // A bordered box of several "row" components (a letter, a title and a description each) is a table that has no table markup. It counts as one only from
  // CARD_ROWS rows on, so a box of one or two labelled paragraphs stays prose.
  const CARD_ROWS = 3;
  const isRowCard = (el) => el.matches('[data-d-component="box"][data-d-has-border]') && Array.from(el.children).filter(child => child.getAttribute('data-d-component') === 'row').length >= CARD_ROWS;
  const cardBlock = (card) => {
    const rows = Array.from(card.children).filter(child => child.getAttribute('data-d-component') === 'row')
      .map(row => Array.from(row.children).filter(cell => !cell.matches(SKIP))
        .map(cell => itemsOf(cell).map(part => paragraph(part.nodes || Array.from(part.el.childNodes), false)).filter(Boolean).join('\n')))
      .filter(row => row.some(cell => cell));
    return rows.length ? { type: 'table', header: [], rows } : null;
  };

  // Any other bordered box with a button or an icon is a widget (see the header comment): pictured as drawn, with its readable content kept as text. The box of a
  // generated file or a draft is not one, and neither is a box that holds code or a writing card, which have their own blocks.
  const isWidget = (el) => el.matches('[data-d-component="box"][data-d-has-border]') && !isRowCard(el) && !el.querySelector(CARD + ',' + CODE)
    && !!el.querySelector('button:not([aria-label="Download file"]),svg[data-d-component="icon"]');
  const COUNTER = /^\d+\s*(?:of|\/)\s*\d+$/i;
  const widgetBlock = (box) => {
    const skipped = (el) => { for (let node = el; node && node !== box; node = node.parentElement) if (node.matches(SKIP)) return true; return false; };
    const within = (el, selector) => { const found = el.closest(selector); return found && found !== box && box.contains(found) ? found : null; };
    const lines = [];
    for (const unit of box.querySelectorAll('p,li,' + HEADINGS.join(','))) {
      if (unit.querySelector('p,li,' + HEADINGS.join(',')) || skipped(unit)) continue;
      const text = paragraph(Array.from(unit.childNodes), !HEADINGS.includes(tagOf(unit)));
      if (text) lines.push({ text, item: within(unit, '[data-d-component="grid-item"]'), row: within(unit, '[data-d-component="row"]') });
    }
    // A pager ("4 of 4") and the label beside it are chrome of the carousel, not content.
    const pagerRows = new Set(lines.filter(line => COUNTER.test(line.text) && line.row).map(line => line.row));
    const entries = [];
    for (const line of lines) {
      if (COUNTER.test(line.text) || (line.row && pagerRows.has(line.row))) continue;
      const last = entries[entries.length - 1];
      if (line.item && last && last.item === line.item) last.text += ' ' + line.text;
      else entries.push({ text: line.text, item: line.item, grid: line.item ? within(line.item, '[data-d-component="grid"]') : null });
    }
    // A strip of numbered labels (icon, "1", "Monitor") is dropped when the lines below it start with the same labels ("Monitor: ...").
    const flat = (text) => text.replace(/\*/g, '').toLowerCase();
    const bare = (entry) => flat(entry.text).replace(/^\d+\s*[.)]?\s*/, '').trim();
    const redundant = (grid) => {
      const strip = entries.filter(entry => entry.grid === grid);
      return strip.every(entry => bare(entry) && entries.some(other => !other.grid && flat(other.text).startsWith(bare(entry) + ':')));
    };
    const kept = entries.filter(entry => !entry.grid || !redundant(entry.grid));
    // A button that toggles an answer ("Show sample answer") says what the text after the question is: the answer, labelled.
    const toggle = Array.from(box.querySelectorAll('button')).map(button => /^(?:show|hide|reveal)\s+(.+)$/i.exec(collapse(button.textContent).trim())).find(Boolean);
    const texts = kept.map(entry => entry.text);
    if (toggle && texts.length > 1) texts.splice(1, 0, '**' + toggle[1].charAt(0).toUpperCase() + toggle[1].slice(1) + '**');
    return { type: 'widget', text: texts.join('\n'), companion: !!box.querySelector('button:not([aria-label="Download file"])') };
  };

  // The reader stamps each table, card or widget it returns with data-wab-shot="<id>" and lists it in result.shots (kind and the index of its block), so the adapter
  // can screenshot the element that ChatGPT drew when the table is too big for text.
  // Stamps of earlier replies are still on the page and their ids restart at 1, so a stale one would be found instead of this reply's.
  for (const name of ['data-wab-shot', 'data-wab-asset']) for (const el of document.querySelectorAll('[' + name + ']')) el.removeAttribute(name);
  let nextShot = 0;
  const addShot = (el, kind) => {
    const id = ++nextShot;
    el.setAttribute('data-wab-shot', String(id));
    result.shots.push({ id, kind, block: blocks.length - 1 });
  };

  let nextAsset = 0;
  const addAsset = (el, kind, name) => {
    const id = ++nextAsset;
    el.setAttribute('data-wab-asset', String(id));
    result.assets.push({ id, kind, name });
    addBlock({ type: 'asset', id });
  };
  const addImage = (img) => {
    const source = img.currentSrc || img.src || '';
    if (!/^(blob:|data:|https:\/\/chatgpt\.com\/)/.test(source) || (img.naturalWidth && img.naturalWidth < 48)) return;
    addAsset(img, 'image', img.getAttribute('alt') || 'image');
  };
  const fileName = (button) => {
    const row = button.closest('[class~="group/resource-row"]');
    const title = row?.querySelector('[title]')?.getAttribute('title');
    if (title) return title;
    const preview = row?.querySelector('[aria-label^="Open preview of "]')?.getAttribute('aria-label');
    return preview ? preview.slice('Open preview of '.length) : 'file';
  };

  const hasBlock = (el) => !!el.querySelector(BLOCKS);
  const itemsOf = (parent) => {
    const out = [];
    let run = [];
    const endRun = () => {
      if (run.some(node => node.textContent.trim())) out.push({ nodes: run });
      run = [];
    };
    for (const node of parent.childNodes) {
      if (node.nodeType === 3) { run.push(node); continue; }
      if (node.nodeType !== 1 || node.matches(SKIP)) continue;
      if (node.matches(BLOCKS) || isRowCard(node) || isWidget(node)) { endRun(); out.push({ el: node }); }
      else if (hasBlock(node)) { endRun(); out.push(...itemsOf(node)); }
      else if (LINES.test(tagOf(node))) { endRun(); run.push(node); endRun(); }
      else run.push(node);
    }
    endRun();
    return out;
  };

  const inProse = (item) => !!(item.el || item.nodes[0].parentElement)?.closest('[data-markdown-text-style]');
  // A list becomes Markdown lines: the marker line, continuation lines, nested lists. A block that cannot live inside Markdown (code, table, asset)
  // ends the pending lines, goes out as its own block, and the rest of the list continues in a new Markdown block.
  const addList = (list) => {
    let lines = [];
    const drain = () => { if (lines.length) addMarkdown(lines.join('\n')); lines = []; };
    const walk = (current, depth) => {
      const ordered = tagOf(current) === 'ol';
      let number = parseInt(current.getAttribute('start') || '1', 10) || 1;
      for (const li of Array.from(current.children).filter(child => tagOf(child) === 'li')) {
        const marker = ordered ? number++ + '. ' : '- ';
        const lead = ' '.repeat(depth) + marker.trimEnd();
        const inner = ' '.repeat(depth + marker.length);
        let started = false;
        const begin = () => { if (!started) { lines.push(lead); started = true; } };
        for (const part of itemsOf(li)) {
          const tag = part.el ? tagOf(part.el) : null;
          const text = part.nodes ? paragraph(part.nodes, true) : (tag === 'p' || HEADINGS.includes(tag) ? paragraph(Array.from(part.el.childNodes), tag === 'p') : null);
          if (text !== null) {
            const rows = text.split('\n');
            if (started) lines.push(inner + rows[0]); else { lines.push(' '.repeat(depth) + marker + rows[0]); started = true; }
            for (const row of rows.slice(1)) lines.push(inner + row);
          } else if (tag === 'ul' || tag === 'ol') {
            begin();
            walk(part.el, depth + marker.length);
          } else {
            begin();
            drain();
            emit(part);
          }
        }
        begin();
      }
    };
    walk(list, 0);
    drain();
  };

  // A writing card (email or message draft with a header label and a copy button) becomes its own draft block between the prose around it. Its body is
  // a ProseMirror document read like prose; ChatGPT's own copy text on the card is the fallback when the body has nothing readable.
  const addCard = (card) => {
    const surface = card.matches('[data-writing-block-variant]') ? card : (card.querySelector('[data-writing-block-variant]') || card);
    const body = card.querySelector('[data-markdown-copy-content],.ProseMirror');
    flush();
    drafting = true;
    const title = cardTitle(card);
    if (title && surface.getAttribute('data-writing-block-variant') === 'email') draftTitle = title;
    const before = blocks.length;
    if (body) for (const part of itemsOf(body)) emit(part);
    if (blocks.length === before && !pending.length) {
      const copy = (card.matches('[data-markdown-copy-text]') ? card : card.querySelector('[data-markdown-copy-text]'))?.getAttribute('data-markdown-copy-text');
      if (copy) addMarkdown(copy.trim());
    }
    flush();
    drafting = false;
    draftTitle = '';
  };

  const emit = (item) => {
    if (item.nodes) {
      if (inProse(item)) addMarkdown(paragraph(item.nodes, true));
      return;
    }
    const el = item.el;
    const tag = tagOf(el);
    if (el.matches('[data-testid="generated-image-gallery"]')) { for (const img of el.querySelectorAll('img')) addImage(img); return; }
    if (tag === 'img') { addImage(el); return; }
    if (tag === 'button') { addAsset(el, 'file', fileName(el)); return; }
    if (!inProse(item)) return;
    if (el.matches(CARD)) { addCard(el); return; }
    if (el.matches(CODE)) { const block = codeBlock(el); if (block.code.trim()) addBlock(block); return; }
    if (isRowCard(el)) { const block = cardBlock(el); if (block) { addBlock(block); addShot(el, 'card'); } return; }
    if (isWidget(el)) { addBlock(widgetBlock(el)); addShot(el, 'widget'); return; }
    if (tag === 'table') { const block = tableBlock(el); if (block) { addBlock(block); addShot(el, 'table'); } return; }
    if (tag === 'hr') addMarkdown('---');
    else if (tag === 'ul' || tag === 'ol') addList(el);
    else if (tag === 'blockquote') {
      const outer = quote;
      quote = outer + '> ';
      for (const part of itemsOf(el)) emit(part);
      quote = outer;
    } else if (HEADINGS.includes(tag)) addMarkdown('#'.repeat(Number(tag.slice(1))) + ' ' + paragraph(Array.from(el.childNodes), false));
    else addMarkdown(paragraph(Array.from(el.childNodes), true));
  };

  for (const root of roots) for (const item of itemsOf(root)) emit(item);
  flush();
  result.blocks = blocks;
  return result;
}`;
