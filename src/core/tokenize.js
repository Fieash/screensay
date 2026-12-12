/* screensay: word, sentence and utterance segmentation.
 * Uses Intl.Segmenter so word boundaries match what the speech engine
 * reports, and so non-space-delimited languages still work. */
(() => {
  'use strict';
  const Say = (globalThis.Say = globalThis.Say || {});
  if (Say.tok) return;

  const HAS_SEG = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function';
  const cache = new Map();
  function seg(lang, granularity) {
    const key = lang + '|' + granularity;
    let s = cache.get(key);
    if (s === undefined) {
      try { s = new Intl.Segmenter(lang || undefined, { granularity }); }
      catch { s = null; }
      cache.set(key, s);
    }
    return s;
  }

  const WORDY = /[\p{L}\p{N}]/u;

  function wordsRegex(text) {
    const out = [];
    const re = /[^\s]+/g;
    let m;
    while ((m = re.exec(text))) {
      // Trim leading/trailing punctuation so the highlight hugs the word.
      let s = m.index, e = m.index + m[0].length;
      while (s < e && !WORDY.test(text[s])) s++;
      while (e > s && !WORDY.test(text[e - 1])) e--;
      if (e > s) out.push({ s, e });
    }
    return out;
  }

  function sentencesRegex(text) {
    const out = [];
    const re = /[^.!?…。！？]*[.!?…。！？]+[\s"'”’)\]]*|[^.!?…。！？]+$/g;
    let m;
    while ((m = re.exec(text))) {
      if (!m[0].trim()) continue;
      out.push({ s: m.index, e: m.index + m[0].length });
    }
    return out.length ? out : [{ s: 0, e: text.length }];
  }

  Say.tok = {
    /** Word-like segments as [{s, e}] half-open offsets into `text`. */
    words(text, lang) {
      if (!text) return [];
      const sg = HAS_SEG ? seg(lang, 'word') : null;
      if (!sg) return wordsRegex(text);
      const out = [];
      for (const part of sg.segment(text)) {
        if (!part.isWordLike) continue;
        const s = part.index, e = s + part.segment.length;
        if (e > s && WORDY.test(part.segment)) out.push({ s, e });
      }
      return out.length ? out : wordsRegex(text);
    },

    /** Sentence spans covering `text` contiguously enough for chunking. */
    sentences(text, lang) {
      if (!text) return [];
      const sg = HAS_SEG ? seg(lang, 'sentence') : null;
      if (!sg) return sentencesRegex(text);
      const out = [];
      for (const part of sg.segment(text)) {
        if (!part.segment.trim()) continue;
        out.push({ s: part.index, e: part.index + part.segment.length });
      }
      return out.length ? out : sentencesRegex(text);
    },

    /**
     * Group sentences into utterance-sized chunks.
     * Short chunks keep seeking and word-event latency low; very long ones
     * get cut off by some speech engines, so we cap them.
     */
    chunks(text, sentences, maxChars) {
      const max = Math.max(60, maxChars || 240);
      const soft = Math.round(max * 0.45); // don't emit crumbs below this
      const out = [];
      let cur = null;

      const push = (s, e) => {
        if (e <= s) return;
        if (cur && cur.e === s && cur.e - cur.s < soft && e - cur.s <= max * 1.5) {
          cur.e = e;
        } else {
          cur = { s, e };
          out.push(cur);
        }
      };

      for (const sent of sentences && sentences.length ? sentences : [{ s: 0, e: text.length }]) {
        let s = sent.s;
        const e = sent.e;
        if (e - s <= max) { push(s, e); continue; }
        // Over-long sentence: break at the last space before the cap.
        while (e - s > max) {
          let cut = -1;
          for (let i = s + max; i > s + Math.round(max * 0.4); i--) {
            if (/[\s]/.test(text[i])) { cut = i + 1; break; }
          }
          if (cut < 0) {
            for (let i = s + max; i > s + Math.round(max * 0.4); i--) {
              if (/[,;:\u2014\u2013)\]]/.test(text[i])) { cut = i + 1; break; }
            }
          }
          if (cut < 0 || cut >= e) cut = s + max;
          push(s, cut);
          cur = null; // never merge across a forced cut
          s = cut;
        }
        push(s, e);
      }
      if (!out.length && text.length) out.push({ s: 0, e: text.length });
      return out;
    },

    /** Index of the last span whose `.s` is <= pos (or -1). Binary search. */
    spanAt(spans, pos) {
      let lo = 0, hi = spans.length - 1, best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (spans[mid].s <= pos) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      return best;
    },
  };
})();
