/* screensay: speech engine, hosted in an offscreen document.
 *
 * Lives here rather than in the service worker so that audio survives the
 * worker being recycled, keeps playing when the user switches tabs, and can
 * use SpeechSynthesis `boundary` events for exact word timing. */
(() => {
  'use strict';
  const Say = globalThis.Say;
  const M = Say.MSG;
  const synth = globalThis.speechSynthesis;

  const cfg = { voiceURI: '', rate: 1, pitch: 1, volume: 1 };
  let gen = -1;               // current reader generation
  let pending = new Set();    // utterance ids still outstanding
  let voices = [];
  let resetAt = 0;

  /**
   * Empty the queue and leave it ready to speak again.
   *
   * SpeechSynthesis pause state is global, not per utterance, so a tab that
   * paused leaves the engine paused for whichever tab speaks next. Calling
   * cancel() while paused wedges Chrome's queue: speaking stays true, no
   * audio is produced and no event ever fires. Clearing the pause on both
   * sides of the cancel is what keeps the queue usable.
   */
  function clearQueue() {
    if (!synth) return;
    try { if (synth.paused) synth.resume(); } catch {}
    try { synth.cancel(); } catch {}
    try { if (synth.paused) synth.resume(); } catch {}
  }

  // ---- voices -----------------------------------------------------------
  function loadVoices() {
    voices = synth ? synth.getVoices() || [] : [];
    return voices;
  }
  if (synth) {
    loadVoices();
    synth.addEventListener('voiceschanged', loadVoices);
  }

  function voicesReady() {
    if (!synth) return Promise.resolve([]);
    if (loadVoices().length) return Promise.resolve(voices);
    return new Promise((resolve) => {
      const done = () => resolve(loadVoices());
      synth.addEventListener('voiceschanged', done, { once: true });
      setTimeout(done, 1500);
    });
  }

  function pickVoice() {
    if (!cfg.voiceURI) return null;
    loadVoices();
    return voices.find((v) => v.voiceURI === cfg.voiceURI) ||
      voices.find((v) => v.name === cfg.voiceURI) || null;
  }

  // ---- event relay ------------------------------------------------------
  function emit(type, data) {
    try {
      chrome.runtime.sendMessage(Object.assign({ target: Say.TARGET.SW, type }, data));
    } catch { /* worker asleep; the reader's heartbeat will revive it */ }
  }

  // ---- speaking ---------------------------------------------------------
  function speakItem(item) {
    if (!synth) return;
    const u = new SpeechSynthesisUtterance(item.text);
    const v = pickVoice();
    if (v) { u.voice = v; u.lang = v.lang; }
    // SpeechSynthesisUtterance rejects a non-finite value, which would throw
    // here and leave the queue stuck, so every value gets a finite default.
    const num = (v, dflt, lo, hi) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
    };
    u.rate = num(cfg.rate, 1, 0.1, 10);
    u.pitch = num(cfg.pitch, 1, 0, 2);
    u.volume = num(cfg.volume, 1, 0, 1);

    const myGen = item.gen;
    const id = item.id;
    let settled = false;

    const finish = (type, extra) => {
      if (settled) return;
      settled = true;
      pending.delete(id);
      if (myGen !== gen) return;
      emit(type, Object.assign({ id, gen: myGen }, extra || {}));
      if (type === M.EV_END && pending.size === 0) emit(M.EV_DRAINED, { gen: myGen });
    };

    u.onstart = () => { if (myGen === gen) emit(M.EV_START, { id, gen: myGen }); };
    u.onboundary = (e) => {
      if (myGen !== gen) return;
      if (e.name && e.name !== 'word') return;   // skip 'sentence' boundaries
      emit(M.EV_WORD, {
        id, gen: myGen,
        charIndex: e.charIndex | 0,
        charLength: e.charLength | 0,
      });
    };
    u.onend = () => finish(M.EV_END);
    u.onerror = (e) => {
      const err = (e && e.error) || 'unknown';
      if (settled) return;
      settled = true;
      if (err === 'interrupted' || err === 'canceled') { pending.delete(id); return; }
      pending.delete(id);
      if (myGen !== gen) return;
      emit(M.EV_ERROR, {
        id, gen: myGen,
        message: 'Speech error: ' + err,
        fatal: err === 'synthesis-unavailable' || err === 'synthesis-failed' ||
               err === 'audio-busy' || err === 'not-allowed' || err === 'language-unavailable' ||
               err === 'voice-unavailable',
      });
      // A failed utterance must not stall the queue.
      if (pending.size === 0) emit(M.EV_DRAINED, { gen: myGen });
    };

    pending.add(id);
    synth.speak(u);
  }

  function applyConfig(c) {
    if (!c) return;
    if (c.voiceURI != null) cfg.voiceURI = c.voiceURI;
    if (c.rate != null) cfg.rate = c.rate;
    if (c.pitch != null) cfg.pitch = c.pitch;
    if (c.volume != null) cfg.volume = c.volume;
  }

  function enqueue(msg) {
    if (!synth) {
      emit(M.EV_ERROR, { message: 'This browser has no speech synthesis available.', fatal: true });
      return;
    }
    if (msg.reset) {
      applyConfig(msg.config);
      gen = msg.gen;
      pending = new Set();
      clearQueue();
      resetAt = Date.now();
      // Chrome occasionally drops a `speak()` issued in the same task as
      // `cancel()`, so give the queue a moment to clear.
      const items = msg.items || [];
      setTimeout(() => {
        if (gen !== msg.gen) return;
        for (const it of items) speakItem(it);
        // A queue that starts out paused never reports a start, so check
        // once more now that something is in it.
        try { if (synth.paused) synth.resume(); } catch {}
      }, 60);
      return;
    }
    if (msg.gen !== gen) return;
    const go = () => { for (const it of (msg.items || [])) speakItem(it); };
    const since = Date.now() - resetAt;
    if (since < 80) setTimeout(go, 80 - since); else go();
  }

  // ---- command handling -------------------------------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (!msg || msg.target !== Say.TARGET.ENGINE) return;
    switch (msg.type) {
      case M.ENGINE_CONFIG:
        applyConfig(msg);
        break;
      case M.ENGINE_SPEAK:
        enqueue(msg);
        break;
      case M.ENGINE_STOP:
        gen = -1;
        pending = new Set();
        clearQueue();
        break;
      case M.ENGINE_PAUSE:
        if (synth && synth.speaking && !synth.paused) synth.pause();
        break;
      case M.ENGINE_RESUME:
        if (synth && synth.paused) synth.resume();
        break;
      case M.GET_VOICES:
        voicesReady().then((list) => {
          respond({
            voices: list.map((v) => ({
              voiceURI: v.voiceURI,
              name: v.name,
              lang: v.lang,
              localService: !!v.localService,
              default: !!v.default,
            })),
          });
        });
        return true;  // async response
      case M.GET_STATE:
        respond({
          speaking: !!(synth && synth.speaking),
          paused: !!(synth && synth.paused),
          pending: pending.size,
          gen,
          cfg: Object.assign({}, cfg),
        });
        break;
      case M.ENGINE_PING:
        break;
    }
    return false;
  });

  emit('engine.ready', {});
})();
