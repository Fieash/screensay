/* screensay — page-side host: builds the text model, owns the reader, draws the
 * on-page controls, and handles click-to-start. Injected on demand so pages
 * you never read cost nothing. */
(() => {
  'use strict';
  const Say = globalThis.Say;
  const M = Say.MSG;

  if (globalThis.__screensayApp) { globalThis.__screensayApp.focusHud(); return; }

  const SEND = (msg) => chrome.runtime.sendMessage(Object.assign({ target: Say.TARGET.SW + ':api' }, msg));

  class App {
    constructor() {
      this.settings = Object.assign({}, Say.DEFAULTS);
      this.reader = null;
      this.hud = null;
      this.ui = null;
      this.lastPoint = { x: 0, y: 0 };
      this.resumeOffer = null;
      this.selectionMode = false;
      this.loading = true;
    }

    async init() {
      this.settings = await Say.settings.get();
      this.reader = new Say.Reader({
        doc: document,
        pageUrl: location.href,
        settings: this.settings,
        onState: (st) => this.onState(st),
      });
      // Listeners and the control bar come up before extraction, so a popup
      // opened in the same moment gets an answer instead of an error.
      this.wire();
      this.buildHud();
      this.loading = true;
      this.renderHud(this.reader.snapshot());
      await this.rescan({ keepPosition: false });
      this.loading = false;
      const saved = await this.reader.savedPosition();
      if (saved && saved.gi > 2) {
        this.resumeOffer = saved;
        this.reader.cursor = saved.gi;
        this.reader.emit();
        this.toast(
          `Resuming at ${Math.round((saved.gi / Math.max(1, this.reader.total)) * 100)}%` +
          (saved.exact ? '' : ' (page changed, nearest match)')
        );
      }
      return this;
    }

    // ---- text model ----------------------------------------------------
    async rescan(opts) {
      const keep = opts && opts.keepPosition && this.reader.ready
        ? this.reader._anchor(this.reader.cursor) : null;
      const { blocks } = Say.extract.fromDocument(document, this.settings);
      let list = blocks;
      if (this.settings.ai && this.settings.ai.enabled) {
        try { list = await this.applyAi(list); } catch (e) { /* non-fatal */ }
      }
      this.reader.setBlocks(list);
      if (keep) {
        const gi = this.reader._reanchor(keep);
        // seekToken, not a bare cursor write: if it is playing, the engine
        // has to be told about the move as well.
        if (gi != null) this.reader.seekToken(gi);
      }
      this.reader.emit();
      return this.reader.total;
    }

    async applyAi(blocks) {
      const fp = Say.hash(blocks.length + '|' + blocks.map((b) => b.text.slice(0, 40)).join('\u0001'));
      const res = await SEND({
        type: M.AI_CLEAN,
        payload: {
          fp,
          blocks: blocks.map((b, i) => ({ i, kind: b.kind, text: b.text })),
        },
      });
      const ops = (res && res.ops) || [];
      if (res && res.error) this.toast('AI cleanup skipped: ' + res.error.slice(0, 120));
      if (!ops.length) return blocks;
      const drop = new Set();
      const rewrite = new Map();
      for (const op of ops) {
        if (op.action === 'drop') drop.add(op.i);
        else if (op.action === 'rewrite') rewrite.set(op.i, op.text);
      }
      const out = [];
      blocks.forEach((b, i) => {
        if (drop.has(i)) return;
        if (rewrite.has(i)) {
          b.text = rewrite.get(i);
          // The rewritten words no longer line up with the DOM, so this block
          // highlights as a whole instead of word by word.
          b.pieces = [];
          b.rewritten = true;
        }
        out.push(b);
      });
      return out;
    }

    // ---- commands ------------------------------------------------------
    async command(cmd, args) {
      const r = this.reader;
      switch (cmd) {
        case 'toggle': return { ok: r.toggle(), state: r.snapshot() };
        case 'play': return { ok: r.play(), state: r.snapshot() };
        case 'pause': return { ok: r.pause(), state: r.snapshot() };
        case 'stop': return { ok: r.stop(), state: r.snapshot() };
        case 'next': return { ok: r.seekSentence(1), state: r.snapshot() };
        case 'prev': return { ok: r.seekSentence(-1), state: r.snapshot() };
        case 'nextBlock': return { ok: r.seekBlock(1), state: r.snapshot() };
        case 'prevBlock': return { ok: r.seekBlock(-1), state: r.snapshot() };
        case 'restart': return { ok: r.seekToken(0, true), state: r.snapshot() };
        case 'setRate': {
          await Say.settings.set({ rate: Say.clampRate(args && args.rate) });
          return { ok: true, state: r.snapshot() };
        }
        case 'setVoice': {
          await Say.settings.set({ voiceURI: (args && args.voiceURI) || '' });
          return { ok: true, state: r.snapshot() };
        }
        case 'seekFraction': return { ok: r.seekFraction(Number(args && args.f) || 0), state: r.snapshot() };
        case 'readSelection': {
          const sel = document.getSelection();
          const { blocks } = Say.extract.fromSelection(sel, this.settings);
          if (!blocks.length) return { ok: false, error: 'Nothing selected.' };
          this.selectionMode = true;
          r.setBlocks(blocks);
          sel.removeAllRanges();
          return { ok: r.seekToken(0, true), state: r.snapshot() };
        }
        case 'readFromContextPoint':
          return {
            ok: r.startFromPoint(this.lastPoint.x, this.lastPoint.y, true),
            state: r.snapshot(),
          };
        case 'rescan': {
          if (this.selectionMode) { this.selectionMode = false; }
          await this.rescan({ keepPosition: true });
          return { ok: true, state: r.snapshot() };
        }
        case 'reset': {
          r.stop();
          r.reconnect();
          await this.rescan({ keepPosition: true });
          return { ok: true, state: r.snapshot() };
        }
        case 'state': return { ok: true, state: r.snapshot() };
        case 'teardown': this.destroy(); return { ok: true };
        default: return { ok: false, error: 'unknown command ' + cmd };
      }
    }

    // ---- events --------------------------------------------------------
    wire() {
      this._onMessage = (msg, _sender, respond) => {
        if (!msg || msg.target !== Say.TARGET.READER) return;
        if (msg.type === 'ping') { respond({ pong: true, state: this.reader.snapshot() }); return; }
        if (msg.type === M.READER_CMD) {
          this.command(msg.cmd, msg.args).then(respond, (e) => respond({ ok: false, error: String(e) }));
          return true;
        }
      };
      chrome.runtime.onMessage.addListener(this._onMessage);

      this._onContext = (e) => { this.lastPoint = { x: e.clientX, y: e.clientY }; };
      document.addEventListener('contextmenu', this._onContext, true);

      this._onClick = (e) => this.onClick(e);
      document.addEventListener('click', this._onClick, true);

      this._onKey = (e) => this.onKey(e);
      document.addEventListener('keydown', this._onKey, true);

      this._onHide = () => { if (this.reader) this.reader._saveNow(); };
      window.addEventListener('pagehide', this._onHide);

      // Kept as a field so repeated inject/close cycles cannot pile listeners
      // up on a reader that no longer exists.
      this._onSettings = (changes, area) => {
        if (area !== 'local' || !changes.settings) return;
        const prev = this.settings;
        const next = Object.assign({}, Say.DEFAULTS, changes.settings.newValue || {});
        this.settings = next;
        this.reader.applySettings(next);
        // Table reading and the boilerplate filters decide what text exists
        // at all, so flipping one has to re-read the page, not just
        // reconfigure the reader.
        if (Say.EXTRACTION_KEYS.some((k) => prev[k] !== next[k])) {
          this.loading = true;
          this.renderHud(this.reader.snapshot());
          this.rescan({ keepPosition: true })
            .catch(() => {})
            .then(() => { this.loading = false; this.reader.emit(); });
        }
      };
      chrome.storage.onChanged.addListener(this._onSettings);
    }

    onClick(e) {
      if (!this.settings.clickToStart || !this.reader.ready) return;
      if (e.button !== 0) return;
      if (e.composedPath().some((n) => n.getAttribute && n.hasAttribute('data-screensay-ui'))) return;
      const t = e.target;
      const interactive = t && t.closest && t.closest(
        'a,button,input,select,textarea,summary,label,audio,video,[contenteditable],' +
        '[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[onclick]'
      );
      if (interactive && !e.altKey) return;
      const sel = document.getSelection();
      if (!e.altKey && sel && !sel.isCollapsed) return;   // user is selecting text
      const started = this.reader.startFromPoint(e.clientX, e.clientY, true);
      if (started && e.altKey) { e.preventDefault(); e.stopPropagation(); }
    }

    onKey(e) {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target;
      if (t && t.closest && t.closest('input,textarea,select,[contenteditable]')) return;
      let handled = true;
      switch (e.key) {
        case 'ArrowRight': this.reader.seekSentence(1); break;
        case 'ArrowLeft': this.reader.seekSentence(-1); break;
        case 'ArrowUp': this.bumpRate(0.25); break;
        case 'ArrowDown': this.bumpRate(-0.25); break;
        default: handled = false;
      }
      if (handled) { e.preventDefault(); e.stopPropagation(); }
    }

    bumpRate(d) {
      const next = Say.clampRate((this.settings.rate || 1) + d);
      Say.settings.set({ rate: next });
      this.toast(next.toFixed(2).replace(/0$/, '') + '×');
    }

    onState(st) {
      this.renderHud(st);
    }

    // ---- on-page controls ----------------------------------------------
    buildHud() {
      if (!this.settings.showHud || this.hud) return;
      const host = document.createElement('div');
      host.setAttribute('data-screensay-ui', 'hud');
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;inset:auto 0 18px 0;' +
        'display:flex;justify-content:center;pointer-events:none;';
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = HUD_HTML;
      (document.body || document.documentElement).appendChild(host);
      this.hud = host;
      this.ui = {
        bar: root.querySelector('.bar'),
        play: root.querySelector('.play'),
        prev: root.querySelector('.prev'),
        next: root.querySelector('.next'),
        slower: root.querySelector('.slower'),
        faster: root.querySelector('.faster'),
        rate: root.querySelector('.rate'),
        close: root.querySelector('.close'),
        fill: root.querySelector('.fill'),
        track: root.querySelector('.track'),
        status: root.querySelector('.status'),
        toast: root.querySelector('.toast'),
      };
      this.ui.play.addEventListener('click', () => this.reader.toggle());
      this.ui.prev.addEventListener('click', () => this.reader.seekSentence(-1));
      this.ui.next.addEventListener('click', () => this.reader.seekSentence(1));
      this.ui.slower.addEventListener('click', () => this.bumpRate(-0.25));
      this.ui.faster.addEventListener('click', () => this.bumpRate(0.25));
      this.ui.close.addEventListener('click', () => this.destroy());
      this.ui.track.addEventListener('click', (e) => {
        const r = this.ui.track.getBoundingClientRect();
        this.reader.seekFraction(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
      });
      this.renderHud(this.reader.snapshot());
    }

    renderHud(st) {
      if (!this.ui) return;
      this.ui.play.textContent = st.state === 'playing' ? '⏸' : '▶';
      this.ui.play.title = st.state === 'playing' ? 'Pause (Alt+R)' : 'Play (Alt+R)';
      this.ui.rate.textContent = String(st.rate).replace(/\.0+$/, '') + '×';
      this.ui.fill.style.width = (st.pct * 100).toFixed(2) + '%';
      const parts = [];
      if (st.error) parts.push(st.error);
      else if (this.loading) parts.push('Reading the page\u2026');
      else if (!st.ready) parts.push('No readable text found');
      else if (st.state === 'ended') parts.push('Finished');
      else if (st.state === 'idle') parts.push('Click any word to start');
      else parts.push(`${st.blockIndex + 1}/${st.blockCount}`);
      if (st.ready && st.state === 'playing' && st.sync === 'estimated') parts.push('timed sync');
      this.ui.status.textContent = parts.join(' · ');
    }

    toast(text) {
      if (!this.ui) return;
      this.ui.toast.textContent = text;
      this.ui.toast.classList.add('show');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => this.ui.toast.classList.remove('show'), 2600);
    }

    focusHud() {
      if (!this.hud) this.buildHud();
      if (this.ui) {
        this.ui.bar.classList.add('ping');
        setTimeout(() => this.ui && this.ui.bar.classList.remove('ping'), 700);
      }
    }

    destroy() {
      try { this.reader.destroy(); } catch {}
      if (this._onMessage) chrome.runtime.onMessage.removeListener(this._onMessage);
      document.removeEventListener('contextmenu', this._onContext, true);
      document.removeEventListener('click', this._onClick, true);
      document.removeEventListener('keydown', this._onKey, true);
      window.removeEventListener('pagehide', this._onHide);
      if (this._onSettings) chrome.storage.onChanged.removeListener(this._onSettings);
      if (this.hud) this.hud.remove();
      this.hud = null; this.ui = null;
      globalThis.__screensayApp = null;
    }
  }

  const HUD_HTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .bar {
    pointer-events: auto;
    display: flex; align-items: center; gap: 2px;
    padding: 6px 8px; border-radius: 14px;
    background: #17171cf2; color: #f2f2f5;
    box-shadow: 0 6px 24px #0000005c, 0 0 0 1px #ffffff1f inset;
    backdrop-filter: blur(8px);
    font-size: 13px; line-height: 1;
    transition: transform .18s ease;
  }
  .bar.ping { transform: translateY(-6px) scale(1.03); }
  button {
    all: unset; cursor: pointer; display: grid; place-items: center;
    min-width: 28px; height: 28px; padding: 0 6px; border-radius: 9px;
    color: #f2f2f5; font-size: 13px;
  }
  button:hover { background: #ffffff1f; }
  button:active { background: #ffffff33; }
  .play { font-size: 14px; }
  .rate { min-width: 40px; text-align: center; font-variant-numeric: tabular-nums; opacity: .9; }
  .sep { width: 1px; height: 18px; background: #ffffff26; margin: 0 5px; }
  .meter { display: flex; flex-direction: column; gap: 4px; margin: 0 6px; }
  .track { width: 150px; height: 5px; border-radius: 3px; background: #ffffff26; cursor: pointer; }
  .fill { height: 100%; width: 0; border-radius: 3px; background: #ffb02e; transition: width .12s linear; }
  .status { font-size: 11px; opacity: .62; white-space: nowrap; max-width: 190px; overflow: hidden; text-overflow: ellipsis; }
  .close { opacity: .5; font-size: 15px; }
  .close:hover { opacity: 1; }
  .toast {
    position: absolute; bottom: 46px; left: 50%; transform: translate(-50%, 6px);
    padding: 7px 12px; border-radius: 10px; background: #17171cf2; color: #f2f2f5;
    font-size: 12px; white-space: nowrap; opacity: 0; pointer-events: none;
    transition: opacity .18s ease, transform .18s ease;
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }
</style>
<div class="bar">
  <button class="prev" title="Previous sentence (Alt+Left)">⏮</button>
  <button class="play" title="Play">▶</button>
  <button class="next" title="Next sentence (Alt+Right)">⏭</button>
  <div class="sep"></div>
  <button class="slower" title="Slower (Alt+Down)">−</button>
  <div class="rate">1×</div>
  <button class="faster" title="Faster (Alt+Up)">+</button>
  <div class="meter">
    <div class="track"><div class="fill"></div></div>
    <div class="status"></div>
  </div>
  <div class="sep"></div>
  <button class="close" title="Close reader">×</button>
</div>
<div class="toast"></div>`;

  const app = new App();
  globalThis.__screensayApp = app;
  app.init().catch((err) => console.warn('[screensay]', err));
})();
