/* screensay: word and sentence highlighting via the CSS Custom Highlight API.
 * Nothing in the page's DOM is modified, so layout, React trees and text
 * selection are all untouched. Two live Ranges get mutated in place. */
(() => {
  'use strict';
  const Say = (globalThis.Say = globalThis.Say || {});
  if (Say.Highlighter) return;

  const SUPPORTED = typeof CSS !== 'undefined' && !!CSS.highlights &&
    typeof Highlight === 'function';

  class Highlighter {
    constructor(doc, theme) {
      this.doc = doc || document;
      this.supported = SUPPORTED;
      this.theme = Object.assign({
        wordColor: '#ffb02e',
        wordTextColor: '#17171c',
        sentenceColor: 'rgba(255, 176, 46, 0.18)',
      }, theme || {});
      this.wordRange = null;
      this.sentRange = null;
      this._style = null;
      if (!this.supported) return;

      this.wordHl = new Highlight();
      this.sentHl = new Highlight();
      // Registration order is paint order: the word sits on top.
      CSS.highlights.set('screensay-sentence', this.sentHl);
      CSS.highlights.set('screensay-word', this.wordHl);
      this._injectStyle();
    }

    _injectStyle() {
      const css = `
::highlight(screensay-sentence) {
  background-color: ${this.theme.sentenceColor};
}
::highlight(screensay-word) {
  background-color: ${this.theme.wordColor};
  color: ${this.theme.wordTextColor};
  text-decoration: none;
}`;
      if (!this._style) {
        this._style = this.doc.createElement('style');
        this._style.setAttribute('data-screensay-ui', 'highlight');
        (this.doc.head || this.doc.documentElement).appendChild(this._style);
      }
      this._style.textContent = css;
    }

    setTheme(theme) {
      Object.assign(this.theme, theme || {});
      if (this.supported) this._injectStyle();
    }

    /** Point a highlight at a DOM span. Returns the Range, or null. */
    _set(which, a, b) {
      if (!this.supported) return null;
      const hl = which === 'word' ? this.wordHl : this.sentHl;
      const key = which === 'word' ? 'wordRange' : 'sentRange';
      if (!a || !b || !a.node || !b.node) { this._clearOne(which); return null; }
      let r = this[key];
      const cap = (n) => (n.nodeType === 3 ? n.length : n.childNodes.length);
      try {
        if (!r) {
          r = this.doc.createRange();
          this[key] = r;
        }
        r.setStart(a.node, Math.max(0, Math.min(a.offset, cap(a.node))));
        r.setEnd(b.node, Math.max(0, Math.min(b.offset, cap(b.node))));
        if (!hl.has(r)) hl.add(r);
        return r;
      } catch {
        this._clearOne(which);
        return null;
      }
    }

    word(a, b) { return this._set('word', a, b); }
    sentence(a, b) { return this._set('sentence', a, b); }

    _clearOne(which) {
      if (!this.supported) return;
      const hl = which === 'word' ? this.wordHl : this.sentHl;
      const key = which === 'word' ? 'wordRange' : 'sentRange';
      if (this[key]) { hl.delete(this[key]); this[key] = null; }
    }

    clear() {
      this._clearOne('word');
      this._clearOne('sentence');
    }

    /** Bounding rect of a live highlight, in viewport coordinates. */
    _rect(range) {
      if (!range) return null;
      try {
        const rect = range.getBoundingClientRect();
        return rect && (rect.width || rect.height) ? rect : null;
      } catch { return null; }
    }

    wordRect() { return this._rect(this.wordRange); }
    sentenceRect() { return this._rect(this.sentRange); }

    destroy() {
      this.clear();
      if (this.supported) {
        CSS.highlights.delete('screensay-word');
        CSS.highlights.delete('screensay-sentence');
      }
      if (this._style && this._style.parentNode) this._style.remove();
      this._style = null;
    }
  }

  Say.Highlighter = Highlighter;
  Say.HIGHLIGHT_SUPPORTED = SUPPORTED;
})();
