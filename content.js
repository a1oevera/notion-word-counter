(() => {
  // One counter per page. If another copy is added later (the extension reloaded, or
  // the background script filled in a tab), the newest copy takes over.
  const me = {};
  window.__notionWordCounter = me;
  document.getElementById('notion-word-counter')?.remove();

  let dead = false;
  let observer = null;
  let backstop = null;

  function alive() {
    if (dead) return false;
    let ok = false;
    try {
      ok = window.__notionWordCounter === me && !!chrome.runtime?.id;
    } catch (_) {}
    if (!ok) {
      dead = true;
      host.remove();
      if (observer) observer.disconnect();
      clearInterval(backstop);
    }
    return ok;
  }

  // ---------- counting ----------

  // Split on whitespace and en/em dashes; a token counts as a word if it has a letter or digit.
  const SPLIT = /[\s–—]+/;
  const WORDISH = /[\p{L}\p{N}]/u;
  const PARA = '\u{2029}'; // between the paragraphs of one block (table rows, a caption)
  const READ_WPM = 238; // average adult silent reading speed
  const SPEAK_WPM = 140; // comfortable presentation pace
  const WORDS_PER_PAGE = 500; // single-spaced, 12 pt, 1" margins

  // Only within a line: a paragraph ending in "Dr." still ends its sentence.
  const ABBREV = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|e\.g|i\.e|approx|Fig)\.[^\S\n]*$/i;
  const sentenceSeg =
    typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : null;

  function countSentences(text) {
    if (!sentenceSeg) return (text.match(/[.!?…]+(?=\s|$)/g) || []).length;
    // The segmenter splits after "Dr." / "Mr." etc.; don't start a new sentence there.
    let n = 0;
    let prev = '';
    for (const { segment } of sentenceSeg.segment(text)) {
      if (WORDISH.test(segment) && !ABBREV.test(prev)) n++;
      prev = segment;
    }
    return n;
  }

  // `headings` is the text of the headings inside `text`. A heading counts as a
  // paragraph but not as a sentence. Each heading is its own line, and the segmenter
  // always breaks at a line end, so its sentences can be subtracted on their own.
  // Paragraphs are lines, or with `byBlock`, the parts between PARA: a block's text keeps
  // its Shift+Enter line breaks, which don't start a new paragraph.
  function stats(text, headings = [], byBlock = false) {
    let words = 0;
    for (const tok of text.split(SPLIT)) if (WORDISH.test(tok)) words++;

    let paragraphs = 0;
    for (const line of text.split(byBlock ? PARA : /[\n\u{2029}]/u)) if (WORDISH.test(line)) paragraphs++;

    let sentences = countSentences(text);
    for (const h of headings) sentences -= countSentences(h);

    // innerText puts a tab between table cells, and Notion leaves a zero-width space
    // at the end of code blocks. Neither is something you typed.
    return {
      words,
      chars: Array.from(text.replace(/[\n\t\u{2029}\u200B\uFEFF]/gu, '')).length,
      charsNoSpaces: Array.from(text.replace(/[\s\u200B\uFEFF]/g, '')).length,
      paragraphs,
      sentences: Math.max(0, sentences),
    };
  }

  const fmt = (n) => n.toLocaleString();
  const plural = (n, word) => `${word}${n === 1 ? '' : 's'}`;

  function fmtPages(words) {
    const p = words / WORDS_PER_PAGE;
    if (p === 0) return '0';
    if (p < 0.1) return '<0.1';
    return p.toFixed(1).replace(/\.0$/, '');
  }

  function fmtTime(words, wpm) {
    const secs = Math.round((words / wpm) * 60);
    if (secs < 60) return `${secs} sec`;
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins} min`;
    return `${Math.floor(mins / 60)} h ${mins % 60} min`;
  }

  const ROWS = [
    ['Pages (est.)', (s) => fmtPages(s.words)],
    ['Words', (s) => fmt(s.words)],
    ['Characters', (s) => fmt(s.chars)],
    ['Characters excluding spaces', (s) => fmt(s.charsNoSpaces)],
    ['Paragraphs', (s) => fmt(s.paragraphs)],
    ['Sentences', (s) => fmt(s.sentences)],
    ['Reading time', (s) => fmtTime(s.words, READ_WPM)],
    ['Speaking time', (s) => fmtTime(s.words, SPEAK_WPM)],
  ];

  // ---------- reading the Notion page ----------

  // Notion can show several pages at once (split view, side peek, center peek). Each has
  // its own .notion-page-content, and we follow whichever one you're working in.
  function visibleRoots() {
    const all = [...document.querySelectorAll('.notion-page-content')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    return all.filter((el) => !all.some((o) => o !== el && o.contains(el)));
  }

  // Which page a node belongs to. Walks up until it reaches the pane holding exactly one
  // page, so clicks on a page's title or header count too. Sidebar clicks return null.
  function rootFor(node, roots) {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    for (; el; el = el.parentElement) {
      let found = null;
      let n = 0;
      for (const r of roots) if (el.contains(r)) (found = r), n++;
      if (n === 1) return found;
      if (n > 1) return null;
    }
    return null;
  }

  let activeRoot = null;
  const seenRoots = new WeakSet();

  function currentRoot(roots, hint) {
    const fresh = roots.filter((r) => !seenRoots.has(r));
    for (const r of fresh) seenRoots.add(r);

    if (hint) activeRoot = hint;
    // A page that just appeared (opened a peek or split, navigated) becomes the one we follow.
    else if (fresh.length) activeRoot = fresh[fresh.length - 1];

    if (!activeRoot || !roots.includes(activeRoot)) {
      activeRoot =
        roots.find((r) => r.closest('.notion-peek-renderer')) ||
        roots.reduce((a, b) => (b.getBoundingClientRect().width > a.getBoundingClientRect().width ? b : a), roots[0]) ||
        null;
    }
    return activeRoot;
  }

  // Clicking or typing in a page makes it the one we count.
  function noteInteraction(e) {
    if (e.target === host) return;
    const r = rootFor(e.target, visibleRoots());
    if (r && r !== activeRoot) {
      activeRoot = r;
      schedule();
    }
  }

  // Block selection (drag across blocks / Esc / Shift+arrows): Notion draws a blue
  // "halo" inside each selected block instead of making a real text selection.
  function selectedBlocks(root) {
    const blocks = new Set();
    for (const halo of root.querySelectorAll('.notion-selectable-halo')) {
      const block = halo.closest('[data-block-id]');
      // A database never counts, and Notion keeps the row you opened in a peek selected,
      // which would otherwise hold the counter on the page behind the peek.
      if (block && !block.closest(SKIP_SELECTOR)) blocks.add(block);
    }

    // Drop blocks nested inside another selected block so text isn't counted twice.
    const all = [...blocks];
    return all.filter((b) => !all.some((o) => o !== b && o.contains(b)));
  }

  // Inline tokens: an @-mention reads as its label (a page mention without its icon), and
  // inline math doesn't count, like equation blocks. Their own text would add stray words
  // and line breaks: a formula is drawn twice, once for screen readers.
  const MENTION = '.notion-text-mention-token';
  const MATH = '.notion-text-equation-token';
  const TOKENS = `${MENTION}, ${MATH}`;
  const tokenText = (el) => (el.matches(MATH) ? '' : (el.querySelector('.notion-page-mention-token__title') || el).textContent);

  // A line of text as it's counted. `learn(token, text)` hears what each mention says.
  function leafText(leaf, learn) {
    if (!leaf.querySelector(TOKENS)) return leaf.innerText;
    let out = '';
    const walk = (n) => {
      if (n.nodeType === Node.TEXT_NODE) out += n.data;
      else if (n.nodeType !== Node.ELEMENT_NODE) return;
      else if (n.tagName === 'BR') out += '\n';
      else if (n.matches(TOKENS)) {
        const text = tokenText(n);
        out += text;
        if (learn) learn(n, text);
      } else for (const c of n.childNodes) walk(c);
    };
    walk(leaf);
    return out;
  }

  // `range` cut down to the part inside `el`, or null if they don't overlap.
  function clampRange(range, el) {
    if (!range.intersectsNode(el)) return null;
    const r = document.createRange();
    r.selectNodeContents(el);
    if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
    return r;
  }

  // The text of `node` that's inside `r`, laid out like innerText, with each block on
  // its own line. (Range.toString() would run the last word of one block into the
  // first word of the next.)
  function rangeText(node, r) {
    if (!r.intersectsNode(node)) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      const start = node === r.startContainer ? r.startOffset : 0;
      const end = node === r.endContainer ? r.endOffset : node.length;
      return node.data.slice(start, end);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    if (node.tagName === 'BR') return '\n';
    if (node.matches(TOKENS)) return tokenText(node);
    const display = getComputedStyle(node).display;
    if (display === 'none') return '';
    const all = document.createRange();
    all.selectNodeContents(node);
    const whole =
      display !== 'contents' &&
      !node.querySelector(TOKENS) &&
      r.compareBoundaryPoints(Range.START_TO_START, all) <= 0 &&
      r.compareBoundaryPoints(Range.END_TO_END, all) >= 0;
    const text = whole ? node.innerText : [...node.childNodes].map((c) => rangeText(c, r)).join('');
    return display.startsWith('inline') || display === 'contents' ? text : `\n${text}\n`;
  }

  // The highlighted part of one page's content, with the range it covers. The page
  // title sits outside .notion-page-content, so a highlight that reaches into the
  // title only counts its body part, and one in the title alone counts as nothing.
  function selectionIn(root, s) {
    const range = s.getRangeAt(0);
    const r = clampRange(range, root);
    if (!r) return null;
    const plain =
      root.contains(range.commonAncestorContainer) && ![...root.querySelectorAll(TOKENS)].some((t) => r.intersectsNode(t));
    return { text: plain ? s.toString() : rangeText(root, r), range: r };
  }

  // Paragraphs a highlight touches: one per line of text (a table row) with a highlighted
  // word, so a Shift+Enter line break inside a paragraph doesn't count as a new one.
  function paragraphsIn(root, range) {
    const rows = new Set();
    for (const leaf of root.querySelectorAll('[data-content-editable-leaf]')) {
      const r = clampRange(range, leaf);
      if (r && WORDISH.test(r.toString())) rows.add(leaf.closest('tr') || leaf);
    }
    return rows.size;
  }

  // Headings in `el` (only the part inside `range`, if given), to leave out of the sentence count.
  const HEADINGS = 'h1, h2, h3, h4, h5, h6';
  function headingTexts(el, range) {
    const out = [];
    for (const h of el.querySelectorAll(HEADINGS)) {
      if (!h.getClientRects().length) continue; // not rendered, so not in innerText either
      if (!range) out.push(h.innerText);
      else {
        const r = clampRange(range, h);
        if (r) out.push(r.toString());
      }
    }
    return out;
  }

  // ---------- the whole page, from Notion ----------
  //
  // Notion only keeps the blocks near the screen on the page (on a long page, 15 to 45 of
  // them), so most of a long page's text isn't there to read. The rest comes from Notion
  // itself: the same requests Notion's own app makes, sent to the Notion site you're on
  // with your login. Nothing goes anywhere else. Blocks on screen are still read from the
  // page, so the count keeps up while you type. If Notion's answer can't be used, the
  // counter falls back to what's on screen.

  // Not counted at all: databases (their rows and buttons aren't your writing), math, and
  // the table of contents (it repeats the headings).
  const SKIP_TYPES = new Set(['collection_view', 'collection_view_page', 'equation', 'table_of_contents', 'breadcrumb']);
  const SKIP_SELECTOR = [...SKIP_TYPES].map((t) => `.notion-${t}-block`).join(', ');
  // Counted by their own text only: what's inside them is a page of its own.
  const LEAF_TYPES = new Set(['page', 'alias']);
  // Only the caption is writing; the rest is a link preview or a file.
  const CAPTION_TYPES = new Set(['image', 'video', 'audio', 'file', 'pdf', 'embed', 'bookmark']);
  const HEADING_TYPES = new Set(['header', 'sub_header', 'sub_sub_header', 'header_4']);

  const blockType = (el) => (el.className.match(/\bnotion-([a-z0-9_]+)-block\b/) || [])[1] || '';

  // A synced copy shows the blocks inside its original, which can be on another page.
  const syncedFrom = (b) => (b.type === 'transclusion_reference' && b.format?.transclusion_reference_pointer?.id) || null;
  const kidsOf = (b, blocks) => (syncedFrom(b) ? blocks.get(syncedFrom(b))?.content || [] : b.content || []);

  // The page a .notion-page-content belongs to: the id on its title block.
  function pageIdFor(root) {
    for (let el = root.parentElement; el; el = el.parentElement) {
      for (const b of el.querySelectorAll('.notion-page-block[data-block-id]')) {
        if (!root.contains(b) && b.querySelector('h1')) return b.dataset.blockId;
      }
      if (el.matches('.notion-frame, .notion-peek-renderer')) break;
    }
    return null;
  }

  function api(path, body) {
    const headers = { 'content-type': 'application/json' };
    // With more than one Notion account signed in, say which one is in use, as Notion does.
    const user = document.cookie.match(/(?:^|;\s*)notion_user_id=([^;]*)/);
    if (user) headers['x-notion-active-user-header'] = decodeURIComponent(user[1]);
    return fetch(`${location.origin}/api/v3/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body),
    }).then((r) => {
      if (!r.ok) throw new Error(`${path}: ${r.status}`);
      return r.json();
    });
  }

  // Names of people and titles of pages, for @-mentions of them.
  const names = new Map();
  const namesAsked = new Set();

  function addRecords(blocks, recordMap) {
    const unwrap = (rec) => rec?.value?.value ?? rec?.value; // newer answers wrap each record once more
    for (const rec of Object.values(recordMap?.block || {})) {
      const b = unwrap(rec);
      if (!b?.id) continue;
      blocks.set(b.id, b);
      if (b.type === 'page') names.set(b.id, plainText(b.properties?.title) || 'Untitled');
    }
    for (const rec of Object.values(recordMap?.notion_user || {})) {
      const u = unwrap(rec);
      if (u?.id) names.set(u.id, u.name || [u.given_name, u.family_name].filter(Boolean).join(' '));
    }
  }

  // Calls `visit(block)` for every block under the page that counts.
  function walkTree(blocks, pageId, visit) {
    const go = (id, depth) => {
      const b = blocks.get(id);
      if (!b || b.alive === false || SKIP_TYPES.has(b.type) || depth > 100) return;
      if (id !== pageId) visit(b);
      if (id === pageId || !LEAF_TYPES.has(b.type)) for (const c of kidsOf(b, blocks)) go(c, depth + 1);
    };
    go(pageId, 0);
  }

  // pageId -> { blocks, startedAt, doneAt, failedAt, busy, stale, urgent, shownKey, ... }
  const trees = new Map();

  async function loadTree(pageId, t) {
    t.busy = true;
    const startedAt = Date.now();
    const urgent = t.urgent;
    try {
      const blocks = new Map();
      let cursor = { stack: [] };
      for (let chunk = 0; chunk < 200; chunk++) {
        const j = await api('loadPageChunk', { pageId, limit: 100, cursor, chunkNumber: chunk, verticalColumns: false });
        addRecords(blocks, j.recordMap);
        cursor = j.cursor;
        if (!cursor?.stack?.length) break;
      }
      const page = blocks.get(pageId);
      if (!page) throw new Error('page missing from answer');

      // Notion leaves out what's inside closed toggles, and the originals of synced copies.
      // Ask for those blocks by id.
      const asked = new Set();
      for (let round = 0; round < 30 && blocks.size < 50000; round++) {
        const missing = [];
        const note = (b) => {
          const from = syncedFrom(b);
          for (const c of from ? [from, ...kidsOf(b, blocks)] : b.content || []) {
            if (!blocks.has(c) && !asked.has(c)) missing.push(c);
          }
        };
        note(page);
        walkTree(blocks, pageId, (b) => LEAF_TYPES.has(b.type) || note(b));
        if (!missing.length) break;
        const unique = [...new Set(missing)];
        for (let i = 0; i < unique.length; i += 100) {
          const ids = unique.slice(i, i + 100);
          for (const id of ids) asked.add(id);
          const pointer = (id) => (page.space_id ? { table: 'block', id, spaceId: page.space_id } : { table: 'block', id });
          const j = await api('syncRecordValuesMain', { requests: ids.map((id) => ({ pointer: pointer(id), version: -1 })) });
          addRecords(blocks, j.recordMap);
        }
      }

      // Names for @-mentions of people and pages that Notion's answer left out.
      const want = new Map();
      walkTree(blocks, pageId, (b) => {
        for (const rt of Object.values(b.properties || {})) {
          for (const seg of Array.isArray(rt) ? rt : []) {
            const m = mentionOf(seg);
            if (!m || (m[0] !== 'u' && m[0] !== 'p') || names.has(m[1]) || namesAsked.has(m[1])) continue;
            namesAsked.add(m[1]);
            const space = m[2] || page.space_id;
            want.set(m[1], m[0] === 'u' ? { table: 'notion_user', id: m[1] } : { table: 'block', id: m[1], ...(space && { spaceId: space }) });
          }
        }
      });
      if (want.size) {
        const requests = [...want.values()].slice(0, 300).map((pointer) => ({ pointer, version: -1 }));
        await api('syncRecordValuesMain', { requests })
          .then((j) => addRecords(new Map(), j.recordMap))
          .catch(() => {}); // pages you can't open: their mentions count once they're on screen
      }
      // If a reload finds nothing new, wait longer before the next one (up to a minute),
      // so something that only looks like an edit can't cause a request every few seconds.
      const ids = [...blocks.keys()].sort().join();
      t.staleWait = t.ids === ids ? Math.min((t.staleWait || 3000) * 2, 60000) : 3000;
      Object.assign(t, { blocks, ids, startedAt, doneAt: Date.now(), stale: false, urgent: null });
      if (urgent) t.reloadedFor = urgent;
    } catch (_) {
      t.failedAt = Date.now();
    } finally {
      t.busy = false;
      schedule();
    }
  }

  let lastEdit = 0; // last change to any page's content
  let lastScroll = 0;

  // The loaded page, or null while it isn't. Reloads it when blocks were added or deleted
  // (once you've paused: right away for a change seen for sure, otherwise after a wait that
  // grows while reloads find nothing new), and once a minute for other people's changes.
  function treeFor(pageId) {
    let t = trees.get(pageId);
    if (!t) trees.set(pageId, (t = { blocks: null, startedAt: 0, doneAt: 0, failedAt: 0, busy: false, stale: false }));
    if (trees.size > 10) trees.delete(trees.keys().next().value); // oldest page first
    const now = Date.now();
    const due = !t.blocks
      ? now - t.failedAt > 30000
      : (t.stale && now - lastEdit > 1500 && now - t.doneAt > (t.urgent ? 1500 : t.staleWait)) || now - t.doneAt > 60000;
    if (due && !t.busy) loadTree(pageId, t);
    return t.blocks ? t : null;
  }

  // What each block on screen says, by id. Kept after a block scrolls away, so text you
  // just wrote still counts before Notion's copy catches up.
  const seen = new Map(); // id -> { text, heading, at }

  function shownBlocks(root, t) {
    const now = Date.now();
    if (seen.size > 50000) seen.clear();
    const shown = new Map(); // id -> { type, text, hasText }
    for (const el of root.querySelectorAll('[data-block-id]')) {
      const id = el.dataset.blockId;
      if (shown.has(id) || el.closest(SKIP_SELECTOR)) continue;
      shown.set(id, { type: blockType(el), rows: new Map(), hasText: false, el });
    }
    // Text lives in "leaves". A table's leaves are its cells: a tab between cells, a paragraph per row.
    for (const leaf of root.querySelectorAll('[data-content-editable-leaf]')) {
      const owner = leaf.closest('[data-block-id]');
      const s = owner && shown.get(owner.dataset.blockId);
      if (!s || leaf.closest(SKIP_SELECTOR)) continue;
      const row = leaf.closest('tr') || leaf;
      if (!s.rows.has(row)) s.rows.set(row, []);
      // Mentions in the block's text: remember what they say, for when it's off screen.
      const title = row === leaf && !CAPTION_TYPES.has(s.type) && t?.blocks.get(owner.dataset.blockId)?.properties?.title;
      s.rows.get(row).push(leafText(leaf, title && ((tok, text) => learnMention(tok, title[tok.dataset.tokenIndex], text))));
      s.hasText = true;
    }
    for (const [id, s] of shown) {
      s.text = [...s.rows.values()].map((cells) => cells.join('\t')).join(PARA);
      s.heading = HEADING_TYPES.has(s.type);
      delete s.rows;
      if (s.hasText) seen.set(id, { text: s.text, heading: s.heading, at: now });
    }
    return shown;
  }

  // ---------- @-mentions and inline math in Notion's copy ----------
  //
  // In a block's text, "‣" stands for a mention and "⁍" for inline math. Math doesn't count.
  // A mention counts as what it says on screen: the last time it was on screen, or until
  // then, a page's title, "@" and a person's name, or the date the way Notion writes it.

  const FORMATS = new Set(['b', 'i', 's', 'c', '_', 'h', 'a', 'm']); // bold, link, color, comment...
  const mentionOf = (seg) => (seg?.[0] === '‣' && (seg[1] || []).find((a) => !FORMATS.has(a[0]))) || null;
  const mentionSeen = new Map(); // what a mention points to -> what it said on screen

  function learnMention(token, seg, text) {
    const m = mentionOf(seg);
    // Notion's copy can be a step behind the screen: check the token is that kind of mention.
    const kind = token.matches('.notion-page-mention-token') ? 'p' : token.matches('.notion-date-mention-token') ? 'd' : '';
    if (!m || token.matches(MATH) || (kind ? m[0] !== kind : m[0] === 'p' || m[0] === 'd')) return;
    if (mentionSeen.size > 5000) mentionSeen.clear();
    mentionSeen.set(JSON.stringify(m), text);
  }

  function plainText(rt) {
    return Array.isArray(rt) ? rt.map((seg) => (seg[0] === '‣' || seg[0] === '⁍' ? '' : seg[0])).join('') : '';
  }

  function richText(rt) {
    if (!Array.isArray(rt)) return '';
    return rt.map((seg) => (seg[0] === '⁍' ? '' : seg[0] === '‣' ? mentionText(mentionOf(seg)) : seg[0])).join('');
  }

  function mentionText(m) {
    if (!m) return '';
    const said = mentionSeen.get(JSON.stringify(m));
    if (said !== undefined) return said;
    if (m[0] === 'u') return names.has(m[1]) ? `@${names.get(m[1])}` : '';
    if (m[0] === 'p') return names.get(m[1]) || '';
    if (m[0] === 'd' && m[1]?.start_date) return `@${dateText(m[1])}`;
    return '';
  }

  // A date mention the way Notion shows it: "Today", "Friday", "Next Friday", "March 1, 2027".
  function dateText(d) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const clock = (time) => new Date(`2000-01-01T${time}`).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const day = (date, time) => {
      const [y, m, n] = date.split('-').map(Number);
      const x = new Date(y, m - 1, n);
      let text = x.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      if (/^[MDY]+[/.-]/.test(d.date_format || '')) text = x.toLocaleDateString('en-US');
      else if (d.date_format === 'relative') {
        const diff = Math.round((x - today) / 864e5);
        const week = Math.floor((diff + ((today.getDay() + 6) % 7)) / 7); // weeks start on Monday
        if (Math.abs(diff) <= 1) text = ['Yesterday', 'Today', 'Tomorrow'][diff + 1];
        else if (Math.abs(week) <= 1) text = ['Last ', '', 'Next '][week + 1] + x.toLocaleDateString('en-US', { weekday: 'long' });
      }
      return time ? `${text} ${clock(time)}` : text;
    };
    const start = day(d.start_date, d.start_time);
    if (!d.end_date) return start;
    const sameDay = d.end_date === d.start_date && d.end_time;
    return `${start} → ${sameDay ? clock(d.end_time) : day(d.end_date, d.end_time)}`;
  }

  function recordText(b, blocks) {
    if (b.type === 'table_row') {
      const order = blocks.get(b.parent_id)?.format?.table_block_column_order || Object.keys(b.properties || {});
      return order.map((col) => richText(b.properties?.[col])).join('\t');
    }
    if (CAPTION_TYPES.has(b.type)) return richText(b.properties?.caption);
    // A code block's caption is a paragraph of its own under the code.
    return [richText(b.properties?.title), richText(b.properties?.caption)].filter(Boolean).join(PARA);
  }

  // One { text, heading } per block, starting at `ids`: from the screen where the block is
  // shown, otherwise from Notion's copy. With `self`, the starting blocks count too, not
  // just what's inside them. `scope` is the element the starting blocks are drawn in.
  function gather(ids, self, t, shown, scope) {
    const out = [];
    const visited = new Set();
    const take = (id) => {
      visited.add(id);
      const b = t.blocks.get(id);
      const s = shown.get(id);
      const type = s?.type || b?.type;
      let fromScreen = false;
      let text = '';
      let heading = HEADING_TYPES.has(type);
      const kept = seen.get(id);
      if (s?.hasText) {
        ({ text, heading } = s);
        fromScreen = true;
      } else if (kept && kept.at > t.startedAt - 3000) {
        ({ text, heading } = kept);
        fromScreen = true;
      } else if (b) {
        text = recordText(b, t.blocks);
      }
      out.push({ text, heading });
      return { b, type, fromScreen };
    };
    const go = (id, counts) => {
      const b = t.blocks.get(id);
      if ((b && (b.alive === false || SKIP_TYPES.has(b.type))) || (!b && !shown.has(id))) return;
      let leaf = false;
      if (counts) {
        const r = take(id);
        // A table shown on screen was read with its rows; Notion's copy keeps rows as children.
        leaf = LEAF_TYPES.has(r.type) || (r.type === 'table' && r.fromScreen);
      }
      if (leaf || !b) return;
      const kids = kidsOf(b, t.blocks);
      // Blocks missing between two that Notion draws one right after the other: deleted
      // since Notion's copy was made.
      const gone = new Set();
      for (let i = 0, prev = -1; i < kids.length; i++) {
        if (!shown.has(kids[i])) continue;
        if (prev >= 0 && i - prev > 1 && adjacent(shown.get(kids[prev]).el, shown.get(kids[i]).el)) {
          for (let j = prev + 1; j < i; j++) gone.add(kids[j]);
        }
        prev = i;
      }
      for (const kid of kids) {
        if (gone.has(kid)) {
          t.stale = true;
          if (t.blocks.get(kid)?.alive !== false) t.edits?.push(kid);
        } else go(kid, true);
      }
    };
    for (const id of ids) go(id, self);
    // Blocks on screen that Notion's copy doesn't have yet (just added, or synced from elsewhere).
    const extra = scope ? [...(self ? [scope] : []), ...scope.querySelectorAll('[data-block-id]')] : [];
    for (const el of extra) {
      const id = el.dataset.blockId;
      if (visited.has(id) || !shown.has(id)) continue;
      visited.add(id);
      if (!t.blocks.has(id)) {
        t.stale = true;
        t.edits?.push(id);
      }
      out.push({ text: shown.get(id).text, heading: shown.get(id).heading });
    }
    return out;
  }

  // Stats add up block by block (each block is its own line), so each block's are kept
  // and only the one you're typing in is counted again.
  const memo = new Map();
  function sumStats(entries) {
    const sum = { words: 0, chars: 0, charsNoSpaces: 0, paragraphs: 0, sentences: 0 };
    for (const { text, heading } of entries) {
      const key = (heading ? 'h' : 'p') + text;
      let s = memo.get(key);
      if (!s) {
        if (memo.size > 20000) memo.clear();
        s = stats(text, heading ? [text] : [], true);
        memo.set(key, s);
      }
      for (const k in sum) sum[k] += s[k];
    }
    return sum;
  }

  // The whole page from Notion's copy plus the screen, or null to count the screen alone.
  function fullPage(root) {
    const pageId = pageIdFor(root);
    const t = pageId && treeFor(pageId);
    if (!t || !t.blocks.has(pageId)) return null;
    const shown = shownBlocks(root, t);
    // Blocks appearing or disappearing without a scroll means some were added or deleted.
    const shownKey = [...shown.keys()].join();
    if (t.shownKey && shownKey !== t.shownKey && Date.now() - lastScroll > 1000) t.stale = true;
    t.shownKey = shownKey;
    t.edits = [];
    const entries = gather([pageId], false, t, shown, root);
    // Blocks added or deleted for sure: reload as soon as you pause, but only once for the
    // same blocks, in case Notion's copy never matches the screen.
    const edits = t.edits.sort().join();
    if (edits && edits !== t.reloadedFor) t.urgent = edits;
    return { pageId, t, shown, entries };
  }

  // Whether Notion draws block element `b` right after `a`, with nothing between them (not
  // even the gap it leaves for blocks it isn't drawing).
  function adjacent(a, b) {
    let wa = a;
    while (wa.parentElement && !wa.parentElement.contains(b)) wa = wa.parentElement;
    let wb = b;
    while (wb.parentElement && wb.parentElement !== wa.parentElement) wb = wb.parentElement;
    return wa !== b && wa.nextElementSibling === wb;
  }

  function isDarkBackground() {
    if (document.body.classList.contains('notion-dark-theme')) return true;
    for (const el of [document.querySelector('.notion-frame'), document.querySelector('.notion-app-inner'), document.body]) {
      if (!el) continue;
      const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      if (!m) continue;
      const [r, g, b, a = 1] = m.map(Number);
      if (a === 0) continue;
      return 0.299 * r + 0.587 * g + 0.114 * b < 128;
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  // ---------- block selections that run off screen ----------
  //
  // Notion only draws the blocks near the screen, and only a drawn block shows that it's
  // selected. So while a selection lasts, the counter remembers which of the page's blocks
  // were selected when Notion last drew them:
  // - Cmd+A (Ctrl+A) that selects every drawn block has selected the whole page.
  // - Otherwise a block selection is one unbroken run (a drag, or Shift-click / Shift+arrows
  //   to extend it), so a block that isn't drawn counts when it sits between selected ones.
  // Nothing on the page shows a selection Notion isn't drawing, so the counter only shows
  // one while at least one selected block is on the page.

  // known: top-level block id -> true (selected), false (not), or [ids of selected blocks inside it]
  // from: the block the text cursor was in when you Shift-clicked or pressed Esc, where the run starts
  const picks = { pageId: null, known: new Map(), selectAll: false, from: null };

  function forgetPicks(keepSelected) {
    if (!keepSelected) picks.known.clear();
    else for (const [id, v] of picks.known) if (v === false) picks.known.delete(id);
  }

  // The block the text cursor is in, if it's in a page.
  function caretBlock() {
    const n = window.getSelection()?.anchorNode;
    const el = n && (n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement);
    return el?.closest('.notion-page-content [data-block-id]')?.dataset.blockId || null;
  }

  // Runs before Notion sees the click or key, so a new selection starts from nothing.
  function selectionEvent(e) {
    if (e.target === host) return; // the counter itself doesn't change the selection
    if (e.type === 'pointerdown') {
      if (e.button !== 0) return;
      const el = e.target;
      if (el instanceof Element && el.clientWidth && (e.offsetX > el.clientWidth || e.offsetY > el.clientHeight)) return; // a scrollbar
      picks.selectAll = false;
      picks.from = e.shiftKey ? caretBlock() : null;
      forgetPicks(e.shiftKey); // Shift-click extends the run: what's between is selected now
      return;
    }
    if (['Shift', 'Meta', 'Control', 'Alt', 'CapsLock', 'PageUp', 'PageDown'].includes(e.key)) return;
    // Esc selects the block you're typing in, and Shift+arrows grow the selection from it.
    // Note that block now: a fast Shift+arrow run can scroll it away before it's counted.
    if (e.key === 'Escape') picks.from = caretBlock();
    else if (!e.shiftKey) picks.from = null;
    const key = (e.key || '').toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    picks.selectAll = mod && key === 'a';
    if (picks.selectAll || (mod && key === 'c')) return;
    forgetPicks(e.shiftKey); // Shift+arrows extend the run; anything else replaces the selection
  }

  // The selected blocks as { text, heading } entries, or null when no blocks are selected.
  // `pickedEls` are the selected blocks Notion has drawn.
  function blockSelection(root, page, pickedEls) {
    const { pageId, t, shown } = page;
    const top = t.blocks.get(pageId).content || [];
    const topSet = new Set(top);
    if (picks.pageId !== pageId) {
      picks.pageId = pageId;
      forgetPicks(false);
    }

    // What's selected among the drawn blocks, by the top-level block it's in.
    const now = new Map();
    const els = new Map(); // id -> drawn element
    const loose = []; // selected blocks Notion's copy doesn't have yet
    for (const el of pickedEls) {
      let outer = null;
      for (let a = el; a && root.contains(a); a = a.parentElement?.closest('[data-block-id]')) {
        if (topSet.has(a.dataset.blockId)) outer = a;
      }
      if (!outer) {
        loose.push(el);
        continue;
      }
      const id = outer.dataset.blockId;
      els.set(id, outer);
      if (el.dataset.blockId === id) now.set(id, true);
      else if (now.get(id) !== true) {
        now.set(id, [...(now.get(id) || []), el.dataset.blockId]);
        els.set(el.dataset.blockId, el);
      }
    }

    const drawn = top.filter((id) => shown.has(id));
    if (pickedEls.length) {
      if (picks.selectAll && drawn.length && drawn.every((id) => now.get(id))) {
        for (const id of top) picks.known.set(id, true);
      }
      picks.selectAll = false;
    }
    for (const id of drawn) picks.known.set(id, now.get(id) ?? false);
    // The run starts at `from` (Shift-click from a text cursor, or Esc), even once Notion
    // stops drawing it before the counter has seen it selected.
    if (pickedEls.length && picks.from) {
      let id = picks.from;
      for (let i = 0; i < 50 && id && !topSet.has(id); i++) id = t.blocks.get(id)?.parent_id;
      if (topSet.has(id) && !shown.has(id) && !picks.known.has(id)) {
        picks.known.set(id, id === picks.from ? true : [picks.from]);
      }
    }
    if (!pickedEls.length) return null;

    // The run around the drawn selected blocks: through blocks never drawn, up to the last
    // selected block before one seen unselected. Selected blocks seen earlier but cut off
    // from the run were deselected since.
    const state = (id) => picks.known.get(id); // undefined: never drawn while selecting
    const i0 = top.findIndex((id) => shown.has(id) && state(id));
    let lo = i0;
    let hi = i0;
    if (i0 >= 0) {
      for (let i = i0 - 1; i >= 0 && state(top[i]) !== false; i--) if (state(top[i])) lo = i;
      for (let i = i0 + 1; i < top.length && state(top[i]) !== false; i++) if (state(top[i])) hi = i;
    }
    const ids = top.filter((id, i) => (i0 >= 0 && i >= lo && i <= hi) || (shown.has(id) && state(id)));

    const out = [];
    for (const id of ids) {
      const v = state(id);
      for (const part of Array.isArray(v) ? v : [id]) out.push(...gather([part], true, t, shown, els.get(part) || null));
    }
    for (const el of loose) out.push(...gather([el.dataset.blockId], true, t, shown, el));
    return ids.length || loose.length ? out : null;
  }

  let lastTotalKey = null;
  let lastTotalStats = null;

  // Everything the widget and the toolbar popup display.
  function measure() {
    const dark = isDarkBackground();
    const roots = visibleRoots();

    // Find the highlight first: whichever page it's in is the page we total. A highlight
    // outside every page's content (sidebar, comments, the title alone) isn't counted.
    let picked = '';
    let pickedRange = null;
    let pickedHeadings = [];
    let pickedBlocks = null;
    let hint = null;
    const s = window.getSelection();
    if (s && !s.isCollapsed && s.rangeCount) {
      hint = rootFor(s.anchorNode, roots);
      const sel = hint && selectionIn(hint, s);
      if (sel && sel.text.trim()) {
        picked = sel.text;
        pickedRange = sel.range;
        pickedHeadings = headingTexts(hint, sel.range);
      }
    }
    if (!picked) {
      const ordered = activeRoot && roots.includes(activeRoot) ? [activeRoot, ...roots.filter((r) => r !== activeRoot)] : roots;
      for (const r of ordered) {
        const blocks = selectedBlocks(r);
        if (blocks.length) {
          pickedBlocks = blocks;
          hint = r;
          break;
        }
      }
    }

    const root = currentRoot(roots, hint);
    if (!root) return { hasPage: false, selecting: false, dark, rows: [], main: '— words', sub: 'no page open' };

    const page = fullPage(root);
    let total;
    if (page) {
      total = sumStats(page.entries);
    } else {
      const text = root.innerText;
      const headings = headingTexts(root);
      // Turning a paragraph into a heading leaves the text the same, so the headings are part of the key.
      const key = `${text}\u0000${headings.join('\u0000')}`;
      if (key !== lastTotalKey) {
        lastTotalKey = key;
        lastTotalStats = stats(text, headings);
        const all = document.createRange();
        all.selectNodeContents(root);
        lastTotalStats.paragraphs = paragraphsIn(root, all) || lastTotalStats.paragraphs;
      }
      total = lastTotalStats;
    }

    let sel = picked ? stats(picked, pickedHeadings) : null;
    if (sel) sel.paragraphs = paragraphsIn(hint, pickedRange) || sel.paragraphs;
    if (!picked && page) {
      // Selected blocks include what's inside them (closed toggles too) and the blocks
      // Notion hasn't drawn.
      const entries = blockSelection(root, page, pickedBlocks && root === hint ? pickedBlocks : []);
      if (entries) sel = sumStats(entries);
    } else if (pickedBlocks) {
      sel = stats(pickedBlocks.map((b) => b.innerText).join('\n'), pickedBlocks.flatMap((b) => headingTexts(b)));
    }
    if (sel && !picked && !sel.words && !sel.chars) sel = null;

    const rows = ROWS.map(([label, f]) => ({ label, value: sel ? `${f(sel)} of ${f(total)}` : f(total) }));
    const main = sel
      ? `${fmt(sel.words)} of ${fmt(total.words)} ${plural(total.words, 'word')}`
      : `${fmt(total.words)} ${plural(total.words, 'word')}`;
    const sub = sel
      ? `${fmt(sel.chars)} of ${fmt(total.chars)} ${plural(total.chars, 'character')}`
      : `${fmt(total.chars)} ${plural(total.chars, 'character')}`;

    return { hasPage: true, selecting: !!sel, dark, rows, main, sub };
  }

  // ---------- widget ----------

  const host = document.createElement('div');
  host.id = 'notion-word-counter';
  Object.assign(host.style, { position: 'fixed', right: '64px', bottom: '16px', zIndex: '2147483000' });

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .box {
        font: 13px/1.35 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, sans-serif;
        padding: 7px 11px;
        border-radius: 8px;
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        white-space: nowrap;
        background: #fff;
        color: #37352f;
        box-shadow: 0 0 0 1px rgba(15,15,15,.06), 0 3px 8px rgba(15,15,15,.12);
        transition: background .15s, color .15s;
      }
      .box.dark {
        background: #252525;
        color: rgba(255,255,255,.88);
        box-shadow: 0 0 0 1px rgba(255,255,255,.09), 0 3px 8px rgba(0,0,0,.4);
      }
      .box.dragging { cursor: grabbing; }

      .main { font-weight: 600; font-variant-numeric: tabular-nums; }
      .sub  { font-size: 11.5px; opacity: .65; font-variant-numeric: tabular-nums; }
      .box.selecting .main { color: #2383e2; }

      .full { display: none; padding: 3px 1px; }
      .box.expanded .compact { display: none; }
      .box.expanded .full { display: block; }

      .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
      .title { font-weight: 600; }
      .badge {
        font-size: 11px; font-weight: 500; color: #2383e2;
        background: rgba(35,131,226,.12); padding: 1px 6px; border-radius: 4px;
        visibility: hidden;
      }
      .box.selecting .badge { visibility: visible; }

      .grid { display: grid; grid-template-columns: auto auto; column-gap: 20px; row-gap: 5px; }
      .label { opacity: .65; }
      .value { text-align: right; font-weight: 500; font-variant-numeric: tabular-nums; }
      .box.selecting .value { color: #2383e2; }
    </style>
    <div class="box" title="Click for all stats · drag to move">
      <div class="compact">
        <div class="main"></div>
        <div class="sub"></div>
      </div>
      <div class="full">
        <div class="head"><span class="title">Word count</span><span class="badge">Selection</span></div>
        <div class="grid"></div>
      </div>
    </div>`;

  const box = shadow.querySelector('.box');
  const mainEl = shadow.querySelector('.main');
  const subEl = shadow.querySelector('.sub');
  const gridEl = shadow.querySelector('.grid');

  let hidden = false;
  let expanded = false;
  let lastKey = '';

  function render(state) {
    const key = JSON.stringify(state) + expanded;
    if (key === lastKey) return;
    lastKey = key;

    mainEl.textContent = state.main;
    subEl.textContent = state.sub;

    gridEl.replaceChildren();
    if (!state.hasPage) {
      const none = document.createElement('div');
      none.className = 'label';
      none.textContent = 'No page open';
      gridEl.append(none);
    }
    for (const { label, value } of state.rows) {
      const l = document.createElement('div');
      l.className = 'label';
      l.textContent = label;
      const v = document.createElement('div');
      v.className = 'value';
      v.textContent = value;
      gridEl.append(l, v);
    }

    box.classList.toggle('selecting', state.selecting);
    box.classList.toggle('dark', state.dark);
    box.classList.toggle('expanded', expanded);
    applyPos();
  }

  function update() {
    if (!alive()) return;
    if (!host.isConnected) document.body.appendChild(host);
    if (hidden) return;
    render(measure());
  }

  // Throttle: Notion mutates the DOM constantly while you type.
  let timer = null;
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      update();
    }, 120);
  }

  // ---------- position (anchored bottom-right so the panel grows up and left) ----------

  let anchor = { right: 64, bottom: 16 };

  function applyPos() {
    const w = host.offsetWidth;
    const h = host.offsetHeight;
    const right = Math.max(4, Math.min(anchor.right, window.innerWidth - w - 4));
    const bottom = Math.max(4, Math.min(anchor.bottom, window.innerHeight - h - 4));
    host.style.right = `${right}px`;
    host.style.bottom = `${bottom}px`;
  }

  function setExpanded(v) {
    expanded = v;
    chrome.storage.local.set({ expanded });
    update();
  }

  // Keep clicks on the widget from stealing focus or clearing your Notion selection.
  box.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  box.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const r = host.getBoundingClientRect();
    const startRight = window.innerWidth - r.right;
    const startBottom = window.innerHeight - r.bottom;
    const sx = e.clientX;
    const sy = e.clientY;
    let dragging = false;
    box.setPointerCapture(e.pointerId);

    const move = (ev) => {
      const dx = ev.clientX - sx;
      const dy = ev.clientY - sy;
      if (!dragging && Math.abs(dx) + Math.abs(dy) < 4) return;
      if (!dragging) {
        dragging = true;
        box.classList.add('dragging');
      }
      anchor = { right: startRight - dx, bottom: startBottom - dy };
      applyPos();
    };
    const up = () => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      box.removeEventListener('pointercancel', up);
      box.classList.remove('dragging');
      if (dragging) {
        anchor = { right: parseFloat(host.style.right), bottom: parseFloat(host.style.bottom) };
        chrome.storage.local.set({ anchor });
      } else {
        setExpanded(!expanded);
      }
    };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    box.addEventListener('pointercancel', up);
  });

  window.addEventListener('resize', applyPos);

  // ---------- settings + toolbar popup ----------

  function applyHidden(v) {
    hidden = !!v;
    host.style.display = hidden ? 'none' : '';
    if (!hidden) {
      lastKey = '';
      update();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.hidden) applyHidden(changes.hidden.newValue);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || !alive()) return;
    if (msg.type === 'nwc-ping') reply(true);
    else if (msg.type === 'nwc-stats') reply(measure());
  });

  // ---------- start ----------

  document.body.appendChild(host);
  update();

  chrome.storage.local.get(['anchor', 'hidden', 'expanded'], (saved) => {
    if (saved.anchor) anchor = saved.anchor;
    expanded = !!saved.expanded;
    lastKey = '';
    applyHidden(saved.hidden);
  });

  // The widget lives in a shadow root, so its own text changes don't retrigger this observer.
  observer = new MutationObserver((muts) => {
    const inPage = (n) => (n.nodeType === 1 ? n : n.parentElement)?.closest('.notion-page-content');
    if (muts.some((m) => inPage(m.target))) lastEdit = Date.now();
    schedule();
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  document.addEventListener('scroll', () => (lastScroll = Date.now()), { capture: true, passive: true });
  window.addEventListener('pointerdown', selectionEvent, true);
  window.addEventListener('keydown', selectionEvent, true);
  document.addEventListener('pointerdown', noteInteraction, true);
  document.addEventListener('focusin', noteInteraction, true);
  document.addEventListener('selectionchange', schedule);
  document.addEventListener('pointerup', schedule, true);
  document.addEventListener('keyup', schedule, true);
  // Backstop in case a selection change slips past the events above.
  backstop = setInterval(() => {
    if (document.visibilityState === 'visible') update();
  }, 2000);
})();
