/* screensay: turn a DOM (or a selection) into ordered, readable blocks.
 *
 * A block is one speakable paragraph:
 *   { kind, text, lang, pieces: [{ t0, t1, node, no }], linkChars, el }
 * `pieces` map half-open ranges of `text` back onto the DOM, one piece per
 * run of non-whitespace characters, so a word highlight is always exact even
 * though `text` has collapsed whitespace and synthesised table labels. */
(() => {
  'use strict';
  const Say = (globalThis.Say = globalThis.Say || {});
  if (Say.extract) return;

  const WORDY = /[\p{L}\p{N}]/u;

  // ---- block builder (shared with the PDF extractor) --------------------
  class Builder {
    constructor() {
      this.blocks = [];
      this.cur = null;
      this._nosep = false;
      this._pendingWs = false;
    }

    /** Suppress the separating space before the next `text()` run, whatever
     *  the source looked like. Used to rejoin words hyphenated across a PDF
     *  line break, and by callers that compute spacing themselves. */
    joinNext() { this._nosep = true; }

    open(kind, el) {
      if (!this.cur) this.cur = { kind: kind || 'p', el: el || null, text: '', pieces: [], linkChars: 0 };
      else if (kind && kind !== 'p') this.cur.kind = kind;
      return this.cur;
    }

    /** Append real text, recording a piece per non-whitespace run.
     *  `mk(offsetInStr)` returns the per-piece DOM payload.
     *
     *  A separating space is inserted only where the source actually had
     *  whitespace. Markup that splits a word therefore stays one word.
     *  Examples: `Super<b>conductors</b>`, `co<wbr>axial`, and
     *  `<span>1</span>,<span>234</span>`. */
    text(str, mk, inLink) {
      if (!str) return;
      const b = this.open();
      const re = /\S+/g;
      let m, first = true;
      while ((m = re.exec(str))) {
        // Within one string, anything between two runs is whitespace; for the
        // first run, whitespace must come from this string's own lead-in or
        // from the tail of whatever was appended last.
        const wsBefore = first ? (m.index > 0 || this._pendingWs) : true;
        const sep = wsBefore && !(first && this._nosep);
        first = false;
        if (sep && b.text.length && !/\s$/.test(b.text)) b.text += ' ';
        const t0 = b.text.length;
        b.text += m[0];
        b.pieces.push(Object.assign({ t0, t1: b.text.length }, mk(m.index)));
        if (inLink) b.linkChars += m[0].length;
      }
      this._nosep = false;
      this._pendingWs = /\s$/.test(str);
    }

    /** Append synthesised text (labels, separators) with no DOM mapping. */
    raw(str) {
      if (!str) return;
      const b = this.open();
      if (/^\s/.test(str) && (!b.text.length || /\s$/.test(b.text))) str = str.replace(/^\s+/, '');
      if (!str) { this._pendingWs = true; return; }
      b.text += str;
      this._nosep = false;
      this._pendingWs = /\s$/.test(str);
    }

    flush() {
      const b = this.cur;
      this.cur = null;
      this._nosep = false;
      this._pendingWs = false;
      if (!b) return;
      // Only the tail is trimmed: `text()` and `raw()` keep the string
      // single-spaced by construction, so piece offsets stay valid.
      b.text = b.text.replace(/\s+$/, '');
      if (!b.text || !WORDY.test(b.text)) return;
      this.blocks.push(b);
    }
  }
  Say.Builder = Builder;

  // ---- what never gets read ---------------------------------------------
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'TITLE', 'HEAD',
    'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO', 'TRACK',
    'MAP', 'AREA', 'SELECT', 'TEXTAREA', 'INPUT', 'BUTTON', 'OPTION', 'OPTGROUP',
    'PROGRESS', 'METER', 'DATALIST', 'DIALOG', 'MATH',
  ]);

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DETAILS', 'SUMMARY', 'DD', 'DIV',
    'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2',
    'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL',
    'P', 'PRE', 'SECTION', 'UL', 'CENTER', 'BLINK', 'MARQUEE',
  ]);

  const BOILER_ROLES = new Set([
    'navigation', 'banner', 'contentinfo', 'search', 'complementary', 'menu',
    'menubar', 'toolbar', 'tablist', 'dialog', 'alertdialog', 'alert', 'status',
    'tooltip', 'presentation-nav',
  ]);

  const BOILER_RE = new RegExp(
    '(?:^|[^a-z])(?:' + [
      'nav', 'navbar', 'navigation', 'menu', 'megamenu', 'sidebar', 'side-?bar',
      'footer', 'site-?footer', 'masthead', 'breadcrumbs?', 'cookie', 'consent',
      'gdpr', 'ccpa', 'banner', 'advert(?:isement)?', 'ads?', 'adslot', 'promo',
      'sponsor(?:ed)?', 'social', 'share', 'sharing', 'related', 'recirc',
      'recommend(?:ed|ations)?', 'more-?stories', 'read-?next', 'comments?',
      'disqus', 'subscribe', 'newsletter', 'signup', 'paywall', 'modal', 'popup',
      'overlay', 'lightbox', 'toolbar', 'pagination', 'pager', 'skip-?link',
      'screen-?reader', 'sr-?only', 'visually-?hidden', 'a11y-?hidden',
      'hidden-?accessible', 'tooltip', 'backdrop', 'noprint', 'print-?only',
      'site-?header', 'global-?header', 'utility-?bar', 'announcement',
    ].join('|') + ')(?:[^a-z]|$)',
    'i'
  );

  const JUNK_LINE_RE = /^(?:advertisement|sponsored|ad|ads|share|tweet|share this|follow us|sign in|log ?in|sign up|subscribe|menu|close|skip to (?:main )?content|accept(?: all)?(?: cookies)?|reject all|manage (?:cookies|preferences)|cookie settings|loading…?|more|read more|next|previous|back to top|print|email|copy link|\d+ ?(?:min(?:ute)?s? read)|photo|image|credit|getty images)[.:!]?$/i;

  function styleOf(el) {
    try { return el.ownerDocument.defaultView.getComputedStyle(el); } catch { return null; }
  }

  function isHidden(el, cs) {
    if (el.hasAttribute('hidden')) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (!cs) return false;
    if (cs.display === 'none') return true;
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    if (cs.contentVisibility === 'hidden') return true;
    if (parseFloat(cs.opacity) === 0) return true;
    // Classic off-screen hiding (clip-based sr-only is kept: screen readers
    // read it, but it is almost always duplicate chrome, so we drop it).
    if (cs.clipPath === 'inset(50%)' || cs.clip === 'rect(0px, 0px, 0px, 0px)') return true;
    return false;
  }

  function isBoiler(el, cs, root) {
    const tag = el.tagName;
    if (tag === 'NAV' || tag === 'ASIDE') return true;
    if (tag === 'HEADER' || tag === 'FOOTER') {
      // Keep an <article>'s own header (headline, byline); drop page chrome.
      const inArticle = el.closest('article, main, [role="main"], [itemprop="articleBody"]');
      if (!inArticle || !root.contains(inArticle)) return true;
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role && BOILER_ROLES.has(role)) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    const id = el.id || '';
    if ((cls || id) && BOILER_RE.test(id + ' ' + cls)) return true;
    if (cs) {
      if (cs.position === 'fixed') return true;
      if (cs.position === 'sticky' && (el.textContent || '').length < 400) return true;
    }
    return false;
  }

  function langOf(el, doc) {
    try {
      const node = el && el.closest ? el.closest('[lang]') : null;
      const l = (node && node.getAttribute('lang')) || doc.documentElement.lang || '';
      return (l.trim().split(/[,;\s]/)[0] || 'en');
    } catch { return 'en'; }
  }

  // ---- main-content pick (readability-lite) -----------------------------
  function pickRoot(doc) {
    const body = doc.body || doc.documentElement;
    if (!body) return null;

    const explicit = doc.querySelector(
      'article[itemprop="articleBody"], [itemprop="articleBody"], main article, article, main, [role="main"]'
    );
    const bodyLen = (body.textContent || '').length;

    const scores = new Map();
    const bump = (el, n) => { if (el) scores.set(el, (scores.get(el) || 0) + n); };

    for (const p of doc.querySelectorAll('p, blockquote, pre, h1, h2, h3, li, td, dd')) {
      const len = (p.textContent || '').trim().length;
      if (len < 25) continue;
      const weight = p.tagName === 'LI' || p.tagName === 'TD' ? 0.3 : 1;
      let el = p.parentElement;
      for (let d = 0; d < 4 && el && el !== doc.documentElement; d++, el = el.parentElement) {
        bump(el, (len * weight) / (d + 1));
      }
    }
    for (const [el, sc] of scores) {
      const cls = typeof el.className === 'string' ? el.className : '';
      if ((cls || el.id) && BOILER_RE.test(el.id + ' ' + cls)) scores.set(el, sc * 0.25);
      if (/^(ARTICLE|MAIN)$/.test(el.tagName)) scores.set(el, scores.get(el) * 1.6);
      if (el.getAttribute && el.getAttribute('role') === 'main') scores.set(el, scores.get(el) * 1.6);
    }

    let best = null, bestScore = 0;
    for (const [el, sc] of scores) if (sc > bestScore) { best = el; bestScore = sc; }

    if (explicit) {
      const eLen = (explicit.textContent || '').trim().length;
      const bLen = best ? (best.textContent || '').trim().length : 0;
      // Prefer the semantic element unless scoring found something much bigger.
      if (eLen > 400 && (!best || bLen < eLen * 1.8 || explicit.contains(best))) return explicit;
    }
    if (best && (best.textContent || '').trim().length > Math.max(300, bodyLen * 0.08)) return best;
    return body;
  }

  // ---- the walk ---------------------------------------------------------
  function extractFrom(root, opts) {
    const doc = root.ownerDocument || document;
    const b = new Builder();
    const o = opts || {};
    const clip = o.clip || null;        // (textNode) -> [start, end] | null
    const seen = new Set();

    function emitText(node, inLink) {
      let data = node.data;
      if (!data) return;
      let from = 0, to = data.length;
      if (clip) {
        const r = clip(node);
        if (!r) return;
        from = r[0]; to = r[1];
        if (to <= from) return;
      }
      const slice = data.slice(from, to);
      b.text(slice, (i) => ({ node, no: from + i }), inLink);
    }

    function emitTable(table, inLink) {
      b.flush();
      const rows = [];
      for (const tr of table.querySelectorAll('tr')) {
        if (tr.closest('table') !== table) continue;  // nested tables handled on their own
        rows.push(tr);
      }
      if (!rows.length) { walk(table, inLink); return; }

      const caption = table.querySelector('caption');
      if (caption && (caption.textContent || '').trim()) {
        b.open('table-caption', caption);
        emitText2(caption, inLink);
        b.raw('. ');
        b.flush();
      }

      // Header row: a <thead> row, or a first row made only of <th>.
      let headerCells = null;
      let startIdx = 0;
      const firstCells = [...rows[0].children].filter((c) => /^T[HD]$/.test(c.tagName));
      if (rows[0].closest('thead') || (firstCells.length && firstCells.every((c) => c.tagName === 'TH'))) {
        headerCells = firstCells.map((c) => (c.textContent || '').replace(/\s+/g, ' ').trim());
        startIdx = 1;
      }

      const dataRows = rows.slice(startIdx);
      const cols = rows.reduce((n, r) => Math.max(n, r.children.length), 0);
      b.open('table-intro', table);
      b.raw(`Table: ${dataRows.length} row${dataRows.length === 1 ? '' : 's'}`);
      if (cols > 1) b.raw(`, ${cols} columns`);
      if (headerCells && headerCells.some(Boolean)) {
        b.raw('. Columns: ' + headerCells.filter(Boolean).join(', '));
      }
      b.raw('. ');
      b.flush();

      const LIMIT = 200;
      dataRows.slice(0, LIMIT).forEach((tr, i) => {
        const cells = [...tr.children].filter((c) => /^T[HD]$/.test(c.tagName));
        if (!cells.length) return;
        b.open('table-row', tr);
        b.raw(`Row ${i + 1}. `);
        let col = 0;
        for (const cell of cells) {
          const txt = (cell.textContent || '').trim();
          const label = headerCells && headerCells[col] ? headerCells[col] : '';
          if (txt) {
            if (label) b.raw(label + ': ');
            emitText2(cell, inLink);
            b.raw('. ');
          } else if (label) {
            b.raw(label + ': blank. ');
          }
          col += Math.max(1, parseInt(cell.getAttribute('colspan') || '1', 10) || 1);
        }
        b.flush();
      });
      if (dataRows.length > LIMIT) {
        b.open('table-row', table);
        b.raw(`${dataRows.length - LIMIT} further rows not read.`);
        b.flush();
      }
    }

    // Append every visible text node under `el` into the current block.
    function emitText2(el, inLink) {
      for (const node of el.childNodes) {
        if (node.nodeType === 3) { emitText(node, inLink); continue; }
        if (node.nodeType !== 1) continue;
        if (SKIP_TAGS.has(node.tagName)) continue;
        const cs = styleOf(node);
        if (isHidden(node, cs)) continue;
        emitText2(node, inLink || node.tagName === 'A');
      }
    }

    function walk(el, inLink) {
      for (const node of el.childNodes) {
        if (node.nodeType === 3) { emitText(node, inLink); continue; }
        if (node.nodeType !== 1) continue;

        const tag = node.tagName;
        // Anything dropped here still separated words on screen, so the next
        // run must not be glued to the previous one.
        if (SKIP_TAGS.has(tag)) { b._pendingWs = true; continue; }
        if (node.hasAttribute('data-screensay-skip') || node.hasAttribute('data-screensay-ui')) continue;
        if (seen.has(node)) continue;
        seen.add(node);

        const cs = styleOf(node);
        if (isHidden(node, cs)) { b._pendingWs = true; continue; }
        if (o.skipBoilerplate && node !== root && isBoiler(node, cs, root)) { b._pendingWs = true; continue; }

        if (tag === 'TABLE') {
          // The row labels are synthesised, so they would be spoken even for
          // cells outside a selection ("Row 1. Cable: . Owner: ."). Inside a
          // selection the table is read as ordinary clipped text instead.
          if (o.readTables !== false && !clip) emitTable(node, inLink);
          else { b.flush(); walk(node, inLink); b.flush(); }
          continue;
        }
        const isCodeBlock = tag === 'PRE' ||
          (tag === 'CODE' && (node.textContent || '').length > 160);
        if (isCodeBlock && o.skipCode !== false) { b.flush(); continue; }
        if (tag === 'BR') { b.raw(' '); continue; }
        if (tag === 'HR') { b.flush(); continue; }

        if (/^H[1-6]$/.test(tag)) {
          b.flush();
          b.open('heading', node);
          walk(node, inLink);
          if (b.cur) b.cur.kind = 'heading';
          b.flush();
          continue;
        }

        const blockish = BLOCK_TAGS.has(tag) ||
          (cs && /^(block|flex|grid|list-item|table|table-row|table-cell|flow-root)$/.test(cs.display));

        if (blockish) {
          b.flush();
          walk(node, inLink);
          if (b.cur && (tag === 'LI' || tag === 'DD' || tag === 'DT')) b.cur.kind = 'list-item';
          if (b.cur && tag === 'BLOCKQUOTE') b.cur.kind = 'quote';
          if (b.cur && tag === 'FIGCAPTION') b.cur.kind = 'caption';
          b.flush();
          continue;
        }

        walk(node, inLink || tag === 'A');
      }
    }

    walk(root, false);
    b.flush();
    return postProcess(b.blocks, doc, o);
  }

  // ---- cleanup ----------------------------------------------------------
  function postProcess(blocks, doc, o) {
    const counts = new Map();
    for (const bl of blocks) {
      const k = bl.text.length < 160 ? bl.text.toLowerCase() : null;
      if (k) counts.set(k, (counts.get(k) || 0) + 1);
    }

    const out = [];
    for (const bl of blocks) {
      const t = bl.text;
      if (t.length < 2 || !WORDY.test(t)) continue;
      if (o.skipBoilerplate !== false) {
        if (JUNK_LINE_RE.test(t)) continue;
        if (t.length < 200 && bl.linkChars / t.length > 0.6) continue;
        if (t.length < 160 && (counts.get(t.toLowerCase()) || 0) >= 3) continue;
      }
      // Nothing of this block was inside the selection: only synthesised
      // text survived, and that is never worth speaking on its own.
      if (o.clip && !bl.pieces.length) continue;
      const prev = out[out.length - 1];
      if (prev && prev.text === t) continue;
      bl.lang = langOf(bl.el, doc);
      // A trailing stop makes the engine pause between paragraphs.
      if (!/[.!?…:;,。！？]$/.test(bl.text)) bl.text += '.';
      bl.index = out.length;
      out.push(bl);
    }
    return out;
  }

  // ---- public API -------------------------------------------------------
  Say.extract = {
    pickRoot,

    /** Blocks for a whole document. */
    fromDocument(doc, opts) {
      const o = opts || {};
      const root = (o.mainContentOnly === false ? (doc.body || doc.documentElement) : pickRoot(doc)) ||
        doc.body || doc.documentElement;
      if (!root) return { blocks: [], root: null };
      let blocks = extractFrom(root, o);
      // Main-content pick missed almost everything: fall back to the body.
      if (blocks.length < 2 && root !== doc.body && doc.body) {
        blocks = extractFrom(doc.body, o);
        return { blocks, root: doc.body };
      }
      return { blocks, root };
    },

    /** Blocks for the current selection only. */
    fromSelection(sel, opts) {
      if (!sel || sel.isCollapsed || !sel.rangeCount) return { blocks: [], root: null };
      const range = sel.getRangeAt(0);
      const root = range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
      if (!root) return { blocks: [], root: null };
      const clip = (node) => {
        if (!range.intersectsNode(node)) return null;
        let s = 0, e = node.data.length;
        if (node === range.startContainer) s = Math.max(s, range.startOffset);
        if (node === range.endContainer) e = Math.min(e, range.endOffset);
        return e > s ? [s, e] : null;
      };
      const blocks = extractFrom(root, Object.assign({}, opts, { clip, skipBoilerplate: false }));
      return { blocks, root };
    },

    /** Which block/offset does a DOM position sit in? */
    locate(blocks, node, offset) {
      for (let i = 0; i < blocks.length; i++) {
        const pieces = blocks[i].pieces;
        for (let j = 0; j < pieces.length; j++) {
          const p = pieces[j];
          if (p.node !== node) continue;
          const len = p.t1 - p.t0;
          if (offset >= p.no && offset <= p.no + len) {
            return { block: i, offset: p.t0 + (offset - p.no) };
          }
        }
      }
      // Not inside a recorded run (clicked whitespace or a skipped node):
      // fall back to the first piece at or after this node in document order.
      // `a.compareDocumentPosition(b)` reports where b sits relative to a, so
      // PRECEDING here means the clicked node comes before this piece, which
      // is exactly the piece wanted.
      for (let i = 0; i < blocks.length; i++) {
        for (const p of blocks[i].pieces) {
          if (!p.node || !p.node.compareDocumentPosition) continue;
          const rel = p.node.compareDocumentPosition(node);
          if (p.node === node || (rel & Node.DOCUMENT_POSITION_PRECEDING)) {
            return { block: i, offset: p.t0 };
          }
        }
      }
      return null;
    },
  };
})();
