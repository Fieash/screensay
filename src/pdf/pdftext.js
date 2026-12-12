/* screensay: PDF text analysis. Positioned text items to lines to paragraphs,
 * with running headers, running footers and page numbers removed.
 *
 * Kept free of any pdf.js import and of the DOM so it can be unit-tested
 * against real documents outside the browser. */
(() => {
  'use strict';
  const Say = (globalThis.Say = globalThis.Say || {});
  if (Say.pdftext) return;

  const HEADER_BAND = 0.93;   // above this fraction of page height = header zone
  const FOOTER_BAND = 0.07;   // below this = footer zone

  /** Flatten one page's text items into positioned entries, in content order. */
  function entriesFor(textContent, viewport) {
    const out = [];
    const items = textContent.items || [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (typeof it.str !== 'string') continue;        // marked-content markers
      const t = it.transform;
      if (!t) continue;
      const fs = Math.hypot(t[2], t[3]) || Math.abs(t[3]) || 10;
      out.push({
        i,
        str: it.str,
        x: t[4],
        y: t[5],
        w: it.width || 0,
        fs,
        fontName: it.fontName,
        hasEOL: !!it.hasEOL,
        transform: t,
      });
    }
    out.pageHeight = viewport.height;
    return out;
  }

  /** Group entries into lines, preserving the PDF's own content order so that
   *  multi-column layouts are not interleaved. */
  function linesFor(entries) {
    const lines = [];
    let cur = null;
    for (const e of entries) {
      if (!e.str.trim() && !e.hasEOL) {
        if (cur) cur.items.push(e);
        continue;
      }
      const brk = cur && Math.abs(e.y - cur.y) > Math.max(1.5, e.fs * 0.4);
      if (!cur || brk) {
        cur = { y: e.y, items: [], fs: e.fs, x0: e.x, x1: e.x };
        lines.push(cur);
      }
      cur.items.push(e);
      cur.fs = Math.max(cur.fs, e.fs);
      cur.x0 = Math.min(cur.x0, e.x);
      cur.x1 = Math.max(cur.x1, e.x + e.w);
      if (e.hasEOL) cur = null;
    }
    for (const l of lines) l.text = l.items.map((i) => i.str).join('').replace(/\s+/g, ' ').trim();
    return lines.filter((l) => l.text);
  }

  const PAGE_NUM_RE = /^(?:page\s*)?[ivxlcdm\d]{1,7}(?:\s*(?:\/|of|\u2013|\u2014|-)\s*[ivxlcdm\d]{1,7})?[.)]?$/i;

  /** Mark running headers/footers and page numbers for removal.
   *  A line in the top/bottom band is dropped when the same shape (digits
   *  masked) shows up in the same band on several pages, or when it is just a
   *  page number. */
  function markFurniture(pages) {
    const tally = new Map();
    const norm = (s) => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

    for (const p of pages) {
      const h = p.vp1.height;
      for (const l of p.lines) {
        const top = l.y > h * HEADER_BAND;
        const bottom = l.y < h * FOOTER_BAND;
        if (!top && !bottom) continue;
        l.band = top ? 'h' : 'f';
        const key = l.band + '|' + norm(l.text);
        if (!tally.has(key)) tally.set(key, new Set());
        tally.get(key).add(p.num);
      }
    }

    const threshold = Math.max(2, Math.ceil(pages.length * 0.3));
    let dropped = 0;
    for (const p of pages) {
      for (const l of p.lines) {
        if (!l.band) continue;
        if (PAGE_NUM_RE.test(l.text) && l.text.length <= 12) { l.drop = true; dropped++; continue; }
        const seen = tally.get(l.band + '|' + norm(l.text));
        if (seen && seen.size >= threshold && pages.length > 1) { l.drop = true; dropped++; }
      }
    }
    return dropped;
  }

  /** Join lines into speakable paragraphs with piece-level DOM mapping. */
  function buildBlocks(pages, settings) {
    const b = new Say.Builder();
    const widths = [];
    const fsWeight = new Map();
    for (const p of pages) {
      for (const l of p.lines) {
        if (l.drop) continue;
        widths.push(l.x1 - l.x0);
        const key = Math.round(l.fs * 2) / 2;
        fsWeight.set(key, (fsWeight.get(key) || 0) + l.text.length);
      }
    }
    widths.sort((a, b2) => a - b2);
    const medianWidth = widths.length ? widths[widths.length >> 1] : 400;

    // Body size is whichever size carries the most characters; anything
    // meaningfully larger is a heading.
    let bodyFs = 11, bodyWeight = -1;
    for (const [size, weight] of fsWeight) {
      if (weight > bodyWeight) { bodyWeight = weight; bodyFs = size; }
    }

    for (const p of pages) {
      const keep = p.lines.filter((l) => !l.drop);
      let prev = null;
      for (const line of keep) {
        const gap = prev ? Math.abs(prev.y - line.y) : 0;
        const bigGap = prev && gap > Math.max(prev.fs, line.fs) * 1.75;
        const fontJump = prev && Math.abs(line.fs - prev.fs) > Math.max(prev.fs, line.fs) * 0.18;
        const prevEnded = prev && /[.!?:;…"”)]$/.test(prev.text);
        const prevShort = prev && (prev.x1 - prev.x0) < medianWidth * 0.62;
        const indented = prev && line.x0 - prev.x0 > line.fs * 0.9;

        let hyphenJoin = false;
        if (prev && !bigGap && !fontJump && /[‐-]$/.test(prev.text) && /^[a-zß-ÿ]/.test(line.text)) {
          hyphenJoin = true;
        }

        const newPara = !prev || bigGap || fontJump ||
          (prevEnded && (prevShort || indented)) ||
          (prevShort && prevEnded);

        if (newPara && !hyphenJoin) {
          b.flush();
          b.open(line.fs > bodyFs * 1.15 && line.text.length < 200 ? 'heading' : 'p', null);
        } else if (prev && !hyphenJoin) {
          b.raw(' ');       // same paragraph, new line
        }

        // PDF text items carry no reliable whitespace between them, so word
        // spacing is decided from glyph positions instead of from the string.
        const lastIdx = line.items.length - 1;
        let prevItem = null;
        line.items.forEach((e, k) => {
          let str = e.str;
          // Trailing hyphen is dropped from the spoken text; the mapping is
          // unaffected because only the tail is cut.
          if (k === lastIdx && hyphenNext(keep, line) && /[‐-]$/.test(str)) {
            str = str.slice(0, -1);
          }
          if (!str) return;
          if (prevItem) {
            const gap = e.x - (prevItem.x + prevItem.w);
            if (/^\s/.test(str) || /\s$/.test(prevItem.str) || gap > e.fs * 0.2) b.raw(' ');
          }
          b.joinNext();
          b.text(str, (off) => ({ page: p.num, item: e.i, no: off }));
          prevItem = { x: e.x, w: e.w, str: e.str };
        });
        prev = line;
      }
      b.flush();
    }

    const out = [];
    for (const bl of b.blocks) {
      if (bl.text.length < 2) continue;
      bl.lang = (settings && settings.lang) || document.documentElement.lang || 'en';
      if (!/[.!?…:;,]$/.test(bl.text)) bl.text += '.';
      bl.index = out.length;
      out.push(bl);
    }
    return out;
  }

  function hyphenNext(lines, line) {
    const i = lines.indexOf(line);
    const nxt = lines[i + 1];
    return !!nxt && /^[a-zß-ÿ]/.test(nxt.text);
  }

  Say.pdftext = { entriesFor, linesFor, markFurniture, buildBlocks, HEADER_BAND, FOOTER_BAND };
})();
