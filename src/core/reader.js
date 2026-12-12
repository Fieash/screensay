/* screensay: the reader. Owns the text model, drives the speech engine through
 * the service worker, and keeps the highlight in sync with the voice.
 *
 * Word sync has two modes:
 *  - `word` boundary events from the speech engine (exact; local voices);
 *  - a self-calibrating time estimator, used when a voice emits no boundary
 *    events (Chrome's network voices). The estimator re-learns characters
 *    per second from every utterance it completes, and snaps to the true
 *    position at each utterance boundary. */
(() => {
  'use strict';
  const Say = (globalThis.Say = globalThis.Say || {});
  if (Say.Reader) return;
  const M = Say.MSG;

  const LOOKAHEAD = 2;          // utterances kept queued ahead of the voice
  const NO_WORD_EVENT_MS = 1200; // after this, assume the voice is silent on words
  const NO_START_MS = 2500;      // after this, assume the utterance never began
  const DEFAULT_CPS = 14.5;     // characters per second at rate 1.0
  const TICK_MS = 60;
  const MAX_DRAIN_RETRIES = 3;  // an engine that drains at once must not loop

  class Reader {
    constructor(opts) {
      const o = opts || {};
      this.doc = o.doc || document;
      this.pageUrl = o.pageUrl || location.href;
      this.scroller = o.scroller || null;      // null = window
      this.resolvePiece = o.resolvePiece || ((p) => (p.node ? { node: p.node } : null));
      this.onState = o.onState || (() => {});
      this.onBlocksNeeded = o.onBlocksNeeded || null;
      this.settings = Object.assign({}, Say.DEFAULTS, o.settings || {});

      this.state = 'idle';       // idle | playing | paused | ended
      this.blocks = [];
      this.tokens = [];
      this.units = [];
      this.cursor = 0;
      this.gen = 0;
      this.port = null;
      this.offsets = new Map();
      this.queueEnd = -1;
      this.curUnit = -1;
      this.estimate = false;
      this.gotWordEvent = false;
      this.cpsPerRate = DEFAULT_CPS;
      this.fingerprint = '';
      this.lastError = null;
      this._ticker = null;
      this._wordTimer = null;
      this._heartbeat = null;
      this._lastScroll = 0;
      this._unitStart = 0;
      this._everStarted = false;
      this._started = false;
      this._startRetries = 0;
      this._startTimer = null;
      this._drainRetries = 0;
      this._engineRebuilt = false;

      this.hl = new Say.Highlighter(this.doc, this.settings);
      this._save = Say.throttle(() => this._saveNow(), 1500);
      this._emitThrottled = Say.throttle(() => this.emit(), 120);
    }

    // ---- text model ----------------------------------------------------
    setBlocks(blocks) {
      // Utterances already queued were cut using the previous settings, so
      // their ids mean nothing against the list we are about to build.
      // Orphan those events. Remember the word, not the index, that
      // playback had reached.
      const wasPlaying = this.state === 'playing';
      const at = this.tokens[this.cursor] || null;
      this.gen++;
      this.offsets = new Map();
      this.queueEnd = -1;
      this.curUnit = -1;

      this.blocks = blocks || [];
      this.tokens = [];
      this.units = [];
      const chunkChars = this.settings.chunkChars || 240;

      for (let bi = 0; bi < this.blocks.length; bi++) {
        const bl = this.blocks[bi];
        const lang = bl.lang || 'en';
        const words = Say.tok.words(bl.text, lang);
        bl.sentences = Say.tok.sentences(bl.text, lang);
        bl.tokStart = this.tokens.length;
        const chunks = Say.tok.chunks(bl.text, bl.sentences, chunkChars);
        // Words and chunks are both sorted by start offset, so one walk
        // through the words assigns them all. Re-scanning the word list for
        // every chunk would be quadratic on a very long block.
        let wi = 0;
        for (const ch of chunks) {
          const u = {
            bi, s: ch.s, e: ch.e,
            text: bl.text.slice(ch.s, ch.e),
            t0: this.tokens.length, t1: this.tokens.length,
          };
          const ui = this.units.length;
          while (wi < words.length && words[wi].s < ch.s) wi++;
          while (wi < words.length && words[wi].s < ch.e) {
            const w = words[wi++];
            this.tokens.push({ bi, s: w.s, e: Math.min(w.e, ch.e), u: ui });
          }
          u.t1 = this.tokens.length;
          if (u.t1 > u.t0) this.units.push(u);
          else if (u.text.trim()) this.units.push(u);  // speak it even if wordless
        }
        bl.tokEnd = this.tokens.length;
      }

      const head = this.blocks.slice(0, 4).map((b) => b.text).join(' ').slice(0, 400);
      const tail = this.blocks.slice(-2).map((b) => b.text).join(' ').slice(-200);
      this.fingerprint = Say.hash(this.blocks.length + '|' + this.tokens.length + '|' + head + '|' + tail);

      if (at) {
        const gi = this.tokenAtBlockOffset(at.bi, at.s);
        if (gi != null) this.cursor = gi;
      }
      this.cursor = Math.min(this.cursor, Math.max(0, this.tokens.length - 1));

      // Resume speaking against the new chunking from the same word.
      if (wasPlaying && this.tokens.length) {
        this._startAt(this.cursor);
      } else {
        // Nothing left to read: do not sit in a playing state for ever.
        if (wasPlaying) this.state = 'idle';
        this.emit();
      }
      return this.tokens.length;
    }

    /** Index of the token covering `offset` within block `bi`, or null. */
    tokenAtBlockOffset(bi, offset) {
      const bl = this.blocks[bi];
      if (!bl || bl.tokEnd == null || bl.tokEnd <= bl.tokStart) return null;
      for (let i = bl.tokStart; i < bl.tokEnd; i++) {
        if (this.tokens[i].e > offset) return i;
      }
      return bl.tokEnd - 1;
    }

    get total() { return this.tokens.length; }
    get ready() { return this.tokens.length > 0; }

    // ---- resume --------------------------------------------------------
    async savedPosition() {
      if (!this.settings.resume) return null;
      const rec = await Say.progress.load(this.pageUrl);
      if (!rec || typeof rec.gi !== 'number') return null;
      // Finishing a document parks the cursor on its last word. Resuming
      // there would look like a reader that plays nothing, so start over.
      if (rec.done) return null;
      const atEnd = (gi) => gi >= this.tokens.length - 3;
      if (rec.fp === this.fingerprint && rec.gi < this.tokens.length) {
        return atEnd(rec.gi) ? null : { gi: rec.gi, exact: true, rec };
      }
      const gi = this._reanchor(rec.anchor);
      return (gi == null || atEnd(gi)) ? null : { gi, exact: false, rec };
    }

    _anchor(gi) {
      const out = [];
      for (let i = gi; i < Math.min(gi + 8, this.tokens.length); i++) {
        const t = this.tokens[i];
        out.push(this.blocks[t.bi].text.slice(t.s, t.e).toLowerCase());
      }
      return out;
    }

    /** Page changed since last visit: find the stored word sequence again. */
    _reanchor(anchor) {
      if (!anchor || anchor.length < 3) return null;
      const want = anchor.map((w) => String(w).toLowerCase());
      const need = Math.max(3, Math.min(5, want.length));
      const word = (i) => {
        const t = this.tokens[i];
        return this.blocks[t.bi].text.slice(t.s, t.e).toLowerCase();
      };
      for (let i = 0; i + need <= this.tokens.length; i++) {
        if (word(i) !== want[0]) continue;
        let hit = 1;
        for (let k = 1; k < want.length && i + k < this.tokens.length; k++) {
          if (word(i + k) === want[k]) hit++; else break;
        }
        if (hit >= need) return i;
      }
      return null;
    }

    _saveNow() {
      if (!this.settings.resume || !this.tokens.length) return;
      const pct = this.tokens.length ? this.cursor / this.tokens.length : 0;
      Say.progress.save(this.pageUrl, {
        gi: this.cursor,
        total: this.tokens.length,
        pct,
        fp: this.fingerprint,
        anchor: this._anchor(this.cursor),
        title: (this.doc.title || '').slice(0, 160),
        url: this.pageUrl,
        done: this.state === 'ended',
      });
    }

    // ---- engine link ---------------------------------------------------
    _connect() {
      if (this.port) return this.port;
      try {
        this.port = chrome.runtime.connect({ name: 'screensay-reader' });
      } catch (e) {
        this.lastError = 'Could not reach the speech engine.';
        this.emit();
        return null;
      }
      this.port.onMessage.addListener((m) => this._onEngine(m));
      this.port.onDisconnect.addListener(() => {
        this.port = null;
        this._stopHeartbeat();
        // The service worker was recycled mid-sentence: pick up where the
        // highlight is, so the listener loses at most one utterance.
        if (this.state === 'playing') setTimeout(() => this._startAt(this.cursor), 120);
      });
      this._sendConfig();
      this._startHeartbeat();
      return this.port;
    }

    /** Drop the link to the engine and clear any stuck state. The next
     *  command opens a fresh port. */
    reconnect() {
      if (this.port) { try { this.port.disconnect(); } catch {} }
      this.port = null;
      this._stopTicker();
      this._stopHeartbeat();
      this._stopWordWatch();
      if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null; }
      this.gen++;
      this.state = this.state === 'playing' || this.state === 'paused' ? 'idle' : this.state;
      this._started = false;
      this._startRetries = 0;
      this.estimate = false;
      this.gotWordEvent = false;
      this.lastError = null;
      this.hl.clear();
      this.emit();
    }

    _send(type, data) {
      const port = this._connect();
      if (!port) return false;
      try { port.postMessage(Object.assign({ type }, data)); return true; }
      catch { this.port = null; return false; }
    }

    _config() {
      const s = this.settings;
      return {
        voiceURI: s.voiceURI || '',
        rate: Say.clampRate(s.rate),
        pitch: s.pitch,
        volume: s.volume,
      };
    }

    _sendConfig() { this._send(M.ENGINE_CONFIG, this._config()); }

    _startHeartbeat() {
      this._stopHeartbeat();
      // Keeps the service worker (and therefore the event relay) alive.
      this._heartbeat = setInterval(() => {
        if (this.state === 'playing' || this.state === 'paused') this._send(M.ENGINE_PING, {});
        else this._stopHeartbeat();
      }, 20000);
    }

    _stopHeartbeat() {
      if (this._heartbeat) { clearInterval(this._heartbeat); this._heartbeat = null; }
    }

    // ---- transport -----------------------------------------------------
    play() {
      if (!this.ready) return false;
      if (this.state === 'paused') return this.resume();
      if (this.state === 'playing') return true;
      return this._startAt(this.cursor);
    }

    toggle() {
      if (this.state === 'playing') return this.pause();
      return this.play();
    }

    /**
     * Chrome's SpeechSynthesis.pause() can leave the whole engine permanently
     * stuck: a later speak() reports that it started, produces no audio and
     * fires no event, and nothing short of a new document recovers it. The
     * pause state is also global, so one tab's pause reaches every other tab.
     * Stopping and starting again from the same word avoids all of that. The
     * cost is that the current word is spoken again on resume.
     */
    pause() {
      if (this.state !== 'playing') return false;
      this.gen++;                       // orphan events from the cancelled queue
      this.state = 'paused';
      this._started = false;
      this._stopTicker();
      this._stopWordWatch();
      if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null; }
      this._send(M.ENGINE_STOP, {});
      this._saveNow();
      this.emit();
      return true;
    }

    resume() {
      if (this.state !== 'paused') return false;
      return this._startAt(this.cursor);
    }

    stop() {
      this.gen++;
      this.state = 'idle';
      if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null; }
      this._started = false;
      this._stopWordWatch();
      this._stopTicker();
      this._stopHeartbeat();
      if (this._everStarted) this._send(M.ENGINE_STOP, {});
      this.hl.clear();
      this._saveNow();
      this.emit();
      return true;
    }

    _startAt(gi, isRetry) {
      if (!this.ready) return false;
      gi = Math.max(0, Math.min(gi, this.tokens.length - 1));
      const tok = this.tokens[gi];
      this.gen++;
      this.cursor = gi;
      this.state = 'playing';
      this.lastError = null;
      this.gotWordEvent = false;
      this._started = false;
      if (!isRetry) this._startRetries = 0;
      this._everStarted = true;
      this.offsets = new Map();
      this.curUnit = tok.u;
      this._unitStart = performance.now();

      const items = [];
      const first = this.units[tok.u];
      items.push(this._item(tok.u, Math.max(0, tok.s - first.s)));
      for (let k = 1; k <= LOOKAHEAD && tok.u + k < this.units.length; k++) {
        items.push(this._item(tok.u + k, 0));
      }
      this.queueEnd = tok.u + items.length - 1;

      // The settings ride along with the request. A standalone config
      // message is dropped while another tab still owns the engine, which
      // would leave this one speaking at the previous tab's voice and rate.
      this._send(M.ENGINE_SPEAK, { reset: true, gen: this.gen, items, config: this._config() });
      this._highlight();
      this._armStartWatch();
      this.emit();
      return true;
    }

    /** Nothing may move the highlight until the engine reports it started
     *  speaking. If it never does, retry once and then say so, rather than
     *  animating the highlight over silence. */
    _armStartWatch() {
      if (this._startTimer) clearTimeout(this._startTimer);
      const gen = this.gen;
      this._startTimer = setTimeout(() => {
        this._startTimer = null;
        if (this.gen !== gen || this.state !== 'playing' || this._started) return;
        if (!this._startRetries) {
          this._startRetries = 1;
          this._startAt(this.cursor, true);
          return;
        }
        // Still silent. The engine's document can reach a state that only a
        // new document clears, so ask for one and try once more.
        if (!this._engineRebuilt) {
          this._engineRebuilt = true;
          chrome.runtime
            .sendMessage({ target: Say.TARGET.SW + ':api', type: M.RESET_ENGINE })
            .then(() => { if (this.state === 'playing') this._startAt(this.cursor, true); })
            .catch(() => {});
          return;
        }
        this.lastError = 'The speech engine did not start. Press play to try again.';
        this.state = 'idle';
        this._stopTicker();
        this._stopHeartbeat();
        this.hl.clear();
        this.emit();
      }, NO_START_MS);
    }

    _item(u, off) {
      const unit = this.units[u];
      this.offsets.set(u, off);
      return { id: u, gen: this.gen, text: unit.text.slice(off), offset: off };
    }

    _feedNext() {
      const next = this.queueEnd + 1;
      if (next >= this.units.length) return;
      this.queueEnd = next;
      this._send(M.ENGINE_SPEAK, { reset: false, gen: this.gen, items: [this._item(next, 0)] });
    }

    // ---- seeking -------------------------------------------------------
    seekToken(gi, autoplay) {
      if (!this.ready) return false;
      gi = Math.max(0, Math.min(gi, this.tokens.length - 1));
      if (this.state === 'playing' || autoplay) return this._startAt(gi);
      this.cursor = gi;
      this._highlight();
      this._save();
      this.emit();
      return true;
    }

    /** Jump by whole sentences (dir = +1 / -1). */
    seekSentence(dir) {
      if (!this.ready) return false;
      const tok = this.tokens[this.cursor];
      const bl = this.blocks[tok.bi];
      const si = Say.tok.spanAt(bl.sentences, tok.s);
      const target = si + (dir > 0 ? 1 : -1);
      if (target >= 0 && target < bl.sentences.length) {
        const from = bl.sentences[target].s;
        for (let i = bl.tokStart; i < bl.tokEnd; i++) {
          if (this.tokens[i].s >= from) return this.seekToken(i);
        }
      }
      return this.seekBlock(dir);
    }

    seekBlock(dir) {
      if (!this.ready) return false;
      const bi = this.tokens[this.cursor].bi;
      for (let n = bi + (dir > 0 ? 1 : -1); n >= 0 && n < this.blocks.length; n += (dir > 0 ? 1 : -1)) {
        const bl = this.blocks[n];
        if (bl.tokEnd > bl.tokStart) return this.seekToken(bl.tokStart);
      }
      return this.seekToken(dir > 0 ? this.tokens.length - 1 : 0);
    }

    seekFraction(f) {
      return this.seekToken(Math.round(f * (this.tokens.length - 1)));
    }

    /** Click-to-start: begin at the word under a DOM position. */
    startFromDom(node, offset, autoplay) {
      const loc = Say.extract.locate(this.blocks, node, offset);
      if (!loc) return false;
      let bl = this.blocks[loc.block];
      let offsetIn = loc.offset;
      // The block may hold no words at all (a label, a lone symbol). Move to
      // the next block that has some, rather than clamping to the last word
      // of the document.
      for (let n = loc.block; bl && bl.tokEnd <= bl.tokStart; n++) {
        bl = this.blocks[n + 1];
        offsetIn = 0;
      }
      if (!bl) return false;
      let gi = bl.tokStart;
      for (let i = bl.tokStart; i < bl.tokEnd; i++) {
        if (this.tokens[i].e > offsetIn) { gi = i; break; }
        gi = i;
      }
      return this.seekToken(gi, autoplay !== false);
    }

    /** Click-to-start from viewport coordinates. */
    startFromPoint(x, y, autoplay) {
      const pos = caretPositionAt(this.doc, x, y);
      if (!pos) return false;
      return this.startFromDom(pos.node, pos.offset, autoplay);
    }

    // ---- settings ------------------------------------------------------
    applySettings(patch) {
      const before = this.settings;
      this.settings = Object.assign({}, before, patch || {});
      this.settings.rate = Say.clampRate(this.settings.rate);
      this.hl.setTheme(this.settings);
      const needsRestart =
        this.settings.rate !== before.rate ||
        this.settings.voiceURI !== before.voiceURI ||
        this.settings.pitch !== before.pitch ||
        this.settings.volume !== before.volume;
      const needsRebuild = this.settings.chunkChars !== before.chunkChars;
      if (needsRestart) this._sendConfig();
      if (needsRebuild) {
        // setBlocks re-cuts the utterances and restarts playback itself.
        this.setBlocks(this.blocks);
        if (this.state === 'paused') { this.state = 'idle'; this.emit(); }
      } else if (needsRestart) {
        // Rate and voice cannot change inside a running utterance, so restart
        // from the word currently highlighted.
        if (this.state === 'playing') this._startAt(this.cursor);
        else if (this.state === 'paused') { this.state = 'idle'; this.emit(); }
      }
      if (!this.settings.highlightSentence) this.hl._clearOne('sentence');
      this.emit();
    }

    setRate(r) { this.applySettings({ rate: Say.clampRate(r) }); return this.settings.rate; }
    setVoice(uri) { this.applySettings({ voiceURI: uri || '' }); }

    // ---- engine events -------------------------------------------------
    _onEngine(msg) {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.gen != null && msg.gen !== this.gen) return;
      switch (msg.type) {
        case M.EV_START: {
          this.curUnit = msg.id;
          this._unitStart = performance.now();
          this._started = true;
          this._startRetries = 0;
          this._engineRebuilt = false;
          // Speech is flowing again, so the recovery budget is spent fairly.
          // A voice with no word events would never reset it otherwise.
          this._drainRetries = 0;
          if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null; }
          this._armWordWatch();
          if (this.estimate) this._startTicker();
          break;
        }
        case M.EV_WORD: {
          this.gotWordEvent = true;
          this._drainRetries = 0;
          if (this.estimate) { this.estimate = false; this._stopTicker(); }
          this._onWord(msg.id, msg.charIndex | 0, msg.charLength | 0);
          break;
        }
        case M.EV_END: {
          if (!this.units[msg.id] || !this.offsets.has(msg.id)) break;
          this._started = false;
          this._calibrate(msg.id);
          // Snap to the end of the utterance so drift cannot accumulate.
          const u = this.units[msg.id];
          if (u && this.estimate && u.t1 > u.t0) this._setCursor(u.t1 - 1);
          this._feedNext();
          if (this.queueEnd > msg.id) this._armStartWatch();
          break;
        }
        case M.EV_DRAINED: {
          // The engine's queue is empty. If text remains, an utterance was
          // dropped rather than the document being finished: continue. Cap
          // the retries, because an engine that drains instantly would
          // otherwise restart for ever.
          if (this.queueEnd < this.units.length - 1 && this.state === 'playing') {
            if (this._drainRetries < MAX_DRAIN_RETRIES) {
              this._drainRetries++;
              this._startAt(this.cursor, true);
              break;
            }
            this.lastError = 'The speech engine stopped early. Press play to try again.';
            this.state = 'idle';
            this._stopTicker();
            this._stopHeartbeat();
            this._stopWordWatch();
            this.hl.clear();
            this.emit();
            break;
          }
          this.state = 'ended';
          this._stopTicker();
          this._stopHeartbeat();
          this.hl.clear();
          this.cursor = Math.max(0, this.tokens.length - 1);
          this._saveNow();
          this.emit();
          break;
        }
        case M.EV_ERROR: {
          if (msg.fatal) {
            this.lastError = msg.message || 'Speech engine error.';
            this.state = 'idle';
            this._stopTicker();
            this.hl.clear();
          }
          this.emit();
          break;
        }
      }
    }

    _onWord(unitId, charIndex) {
      const u = this.units[unitId];
      if (!u) return;
      const off = this.offsets.get(unitId);
      // Not an utterance this generation queued, or an index that cannot be
      // inside it: a stale event that would throw the highlight somewhere
      // else entirely.
      if (off === undefined) return;
      const abs = u.s + off + charIndex;
      if (abs < u.s || abs > u.e) return;
      const gi = this._tokenIn(u, abs);
      if (gi != null) this._setCursor(gi);
    }

    /** Token in unit `u` whose span covers (or last starts at or before) `abs`. */
    _tokenIn(u, abs) {
      if (u.t1 <= u.t0) return null;
      let lo = u.t0, hi = u.t1 - 1, best = u.t0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.tokens[mid].s <= abs) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      return best;
    }

    _calibrate(unitId) {
      const u = this.units[unitId];
      if (!u || !this._unitStart) return;
      const secs = (performance.now() - this._unitStart) / 1000;
      const chars = u.text.length - (this.offsets.get(unitId) || 0);
      if (secs > 0.3 && chars > 20) {
        const cps = chars / secs / Math.max(0.1, this.settings.rate);
        if (cps > 3 && cps < 60) this.cpsPerRate = this.cpsPerRate * 0.7 + cps * 0.3;
      }
    }

    _stopWordWatch() {
      if (this._wordTimer) { clearTimeout(this._wordTimer); this._wordTimer = null; }
    }

    _armWordWatch() {
      this._stopWordWatch();
      const gen = this.gen;
      this._wordTimer = setTimeout(() => {
        this._wordTimer = null;
        // A restart since this timer was armed makes it meaningless: the new
        // generation may well report word boundaries.
        if (this.gen !== gen) return;
        if (this.gotWordEvent || this.state !== 'playing') return;
        // This voice reports no word boundaries. Estimate instead.
        this.estimate = true;
        this._startTicker();
        this.emit();
      }, NO_WORD_EVENT_MS);
    }

    _startTicker() {
      if (this._ticker) return;
      this._ticker = setInterval(() => this._tick(), TICK_MS);
    }

    _stopTicker() {
      if (this._ticker) { clearInterval(this._ticker); this._ticker = null; }
    }

    _tick() {
      if (this.state !== 'playing' || !this._started) return;
      const u = this.units[this.curUnit];
      if (!u || !this._unitStart) return;
      const secs = (performance.now() - this._unitStart) / 1000;
      const chars = secs * this.cpsPerRate * Math.max(0.1, this.settings.rate);
      const abs = u.s + (this.offsets.get(this.curUnit) || 0) + chars;
      const gi = this._tokenIn(u, abs);
      if (gi != null && gi >= this.cursor) this._setCursor(gi);
    }

    // ---- highlight -----------------------------------------------------
    _setCursor(gi) {
      if (gi === this.cursor) return;
      this.cursor = gi;
      this._highlight();
      this._save();
      this._emitThrottled();
    }

    _pieceAt(bl, offset) {
      const pieces = bl.pieces;
      if (!pieces || !pieces.length) return null;
      let lo = 0, hi = pieces.length - 1, best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pieces[mid].t0 <= offset) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      if (best < 0) return null;
      const p = pieces[best];
      if (offset > p.t1) return null;      // offset lands in synthesised text
      return { piece: p, within: offset - p.t0 };
    }

    _dom(bl, offset) {
      const hit = this._pieceAt(bl, offset);
      if (!hit) return null;
      const res = this.resolvePiece(hit.piece);
      if (!res || !res.node) return null;
      const base = res.offset != null ? res.offset : hit.piece.no;
      return { node: res.node, offset: base + hit.within };
    }

    /** Nearest mapped position inside [from, to]. Used for sentences. */
    _domClamped(bl, from, to) {
      let a = this._dom(bl, from);
      if (!a) {
        for (const p of bl.pieces) {
          if (p.t0 >= from && p.t0 <= to) { a = this._dom(bl, p.t0); break; }
        }
      }
      let b = this._dom(bl, to);
      if (!b) {
        for (let i = bl.pieces.length - 1; i >= 0; i--) {
          const p = bl.pieces[i];
          if (p.t1 <= to && p.t1 >= from) { b = this._dom(bl, p.t1); break; }
        }
      }
      return a && b ? { a, b } : null;
    }

    _highlight() {
      const wantWord = this.settings.highlightWord;
      const wantSentence = this.settings.highlightSentence;
      if (!this.ready || (!wantWord && !wantSentence)) return;
      const tok = this.tokens[this.cursor];
      if (!tok) return;
      const bl = this.blocks[tok.bi];

      // A block the cleanup pass rewrote has no DOM mapping left, so show the
      // whole element instead of a word that would land in the wrong place.
      if ((!bl.pieces || !bl.pieces.length) && bl.el) {
        this.hl._clearOne('word');
        if (wantSentence) {
          this.hl.sentence({ node: bl.el, offset: 0 }, { node: bl.el, offset: bl.el.childNodes.length });
        }
        if (this.settings.autoScroll) this._scrollIntoView();
        return;
      }

      if (wantSentence) {
        const si = Say.tok.spanAt(bl.sentences, tok.s);
        const sent = si >= 0 ? bl.sentences[si] : null;
        const span = sent ? this._domClamped(bl, sent.s, Math.min(sent.e, bl.text.length)) : null;
        if (span) this.hl.sentence(span.a, span.b); else this.hl._clearOne('sentence');
      }

      if (wantWord) {
        const a = this._dom(bl, tok.s);
        const b = this._dom(bl, tok.e);
        if (a && b) this.hl.word(a, b); else this.hl._clearOne('word');
      } else {
        this.hl._clearOne('word');
      }

      if (this.settings.autoScroll) this._scrollIntoView();
    }

    /**
     * Re-resolve the highlight after the host's layout changed, for instance
     * when the PDF viewer rebuilds its pages at a new zoom. Pass false to
     * leave the scroll position alone: the caller usually wants to keep the
     * page the reader is looking at, not jump to the spoken word.
     */
    refreshHighlight(scroll) {
      const want = this.settings.autoScroll;
      if (scroll === false) this.settings.autoScroll = false;
      try { this._highlight(); } finally { this.settings.autoScroll = want; }
    }

    _scrollIntoView() {
      const now = performance.now();
      if (now - this._lastScroll < 250) return;
      const rect = this.hl.wordRect() || this.hl.sentenceRect();
      if (!rect) return;
      const sc = this.scroller;
      const view = sc
        ? sc.getBoundingClientRect()
        : { top: 0, bottom: this.doc.documentElement.clientHeight, height: this.doc.documentElement.clientHeight };
      const topBand = view.top + view.height * 0.15;
      const botBand = view.top + view.height * 0.72;
      if (rect.top >= topBand && rect.bottom <= botBand) return;
      this._lastScroll = now;
      const delta = rect.top - (view.top + view.height * 0.35);
      if (sc) sc.scrollBy({ top: delta, behavior: 'smooth' });
      else this.doc.defaultView.scrollBy({ top: delta, behavior: 'smooth' });
    }

    // ---- status ---------------------------------------------------------
    snapshot() {
      const tok = this.tokens[this.cursor];
      const bl = tok ? this.blocks[tok.bi] : null;
      return {
        state: this.state,
        ready: this.ready,
        cursor: this.cursor,
        total: this.tokens.length,
        pct: this.tokens.length ? this.cursor / this.tokens.length : 0,
        blockIndex: tok ? tok.bi : 0,
        blockCount: this.blocks.length,
        word: bl ? bl.text.slice(tok.s, tok.e) : '',
        sync: this.estimate ? 'estimated' : (this.gotWordEvent ? 'exact' : 'pending'),
        rate: this.settings.rate,
        voiceURI: this.settings.voiceURI || '',
        error: this.lastError,
        title: (this.doc.title || '').slice(0, 160),
        url: this.pageUrl,
      };
    }

    emit() { try { this.onState(this.snapshot()); } catch {} }

    destroy() {
      this.stop();
      this.hl.destroy();
      if (this.port) { try { this.port.disconnect(); } catch {} this.port = null; }
    }
  }

  /** Cross-browser caret-from-point. */
  function caretPositionAt(doc, x, y) {
    if (doc.caretPositionFromPoint) {
      let pos = null;
      try { pos = doc.caretPositionFromPoint(x, y, { shadowRoots: [] }); }
      catch { try { pos = doc.caretPositionFromPoint(x, y); } catch {} }
      if (pos && pos.offsetNode && pos.offsetNode.nodeType === 3) {
        return { node: pos.offsetNode, offset: pos.offset };
      }
    }
    if (doc.caretRangeFromPoint) {
      const r = doc.caretRangeFromPoint(x, y);
      if (r && r.startContainer && r.startContainer.nodeType === 3) {
        return { node: r.startContainer, offset: r.startOffset };
      }
    }
    return null;
  }

  Say.Reader = Reader;
  Say.caretPositionAt = caretPositionAt;
})();
