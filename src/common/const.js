/* screensay: shared constants and settings helpers.
 * Loaded as a classic script in every context (content script, service worker,
 * offscreen document, popup, options, PDF viewer) and hangs everything off a
 * single `Say` global so no bundler is needed. */
(() => {
  'use strict';
  const Say = (globalThis.Say = globalThis.Say || {});
  if (Say.MSG) return;

  // ---- message envelopes -----------------------------------------------
  Say.TARGET = { SW: 'screensay-sw', ENGINE: 'screensay-engine', READER: 'screensay-reader' };
  Say.MSG = {
    // reader -> service worker (over a long-lived port)
    ENGINE_CONFIG: 'engine.config',
    ENGINE_SPEAK: 'engine.speak',
    ENGINE_STOP: 'engine.stop',
    ENGINE_PAUSE: 'engine.pause',
    ENGINE_RESUME: 'engine.resume',
    ENGINE_PING: 'engine.ping',
    // engine -> reader
    EV_START: 'ev.start',
    EV_WORD: 'ev.word',
    EV_END: 'ev.end',
    EV_DRAINED: 'ev.drained',
    EV_ERROR: 'ev.error',
    // one-shot requests
    GET_VOICES: 'get.voices',
    GET_STATE: 'get.state',
    READER_CMD: 'reader.cmd',
    HARD_RESET: 'hard.reset',
    RESET_ENGINE: 'reset.engine',
    ENSURE_READER: 'ensure.reader',
    AI_CLEAN: 'ai.clean',
    OPEN_PDF: 'open.pdf',
  };

  // Changing any of these changes what gets extracted, so the page has to be
  // read again rather than just reconfigured.
  Say.EXTRACTION_KEYS = ['readTables', 'skipBoilerplate', 'mainContentOnly', 'skipCode'];

  Say.MAX_RATE = 4;
  Say.MIN_RATE = 0.5;

  // ---- defaults ---------------------------------------------------------
  Say.DEFAULTS = {
    rate: 1.0,
    pitch: 1.0,
    volume: 1.0,
    voiceURI: '',            // '' = platform default
    allVoices: false,        // false = curated, reliable voices only
    chunkChars: 240,         // utterance size; smaller = snappier seeking
    highlightWord: true,
    highlightSentence: true,
    autoScroll: true,
    showHud: true,
    clickToStart: true,
    mainContentOnly: true,   // readability-style main-content pick
    skipBoilerplate: true,   // nav / header / footer / cookie bars ...
    skipCode: true,          // don't read <pre> blocks
    readTables: true,        // serialise tables as "header: value" per row
    resume: true,            // remember and offer the last position
    autoResume: true,        // jump straight back to it on play
    pdfAutoOpen: false,      // intercept .pdf navigations
    wordColor: '#ffb02e',
    wordTextColor: '#17171c',
    sentenceColor: 'rgba(255, 176, 46, 0.18)',
    ai: {
      enabled: false,
      provider: 'gemini',    // 'gemini' | 'anthropic'
      model: '',             // '' = provider default
      apiKey: '',
      maxBlocks: 220,
    },
  };

  Say.AI_DEFAULT_MODEL = {
    gemini: 'gemini-flash-latest',
    anthropic: 'claude-haiku-5-5',
  };

  // ---- settings ---------------------------------------------------------
  const AREA = () => chrome.storage.local;

  Say.settings = {
    async get() {
      const { settings } = await AREA().get('settings');
      const s = Object.assign({}, Say.DEFAULTS, settings || {});
      s.ai = Object.assign({}, Say.DEFAULTS.ai, (settings && settings.ai) || {});
      s.rate = Say.clampRate(s.rate);
      return s;
    },
    async set(patch) {
      const cur = await Say.settings.get();
      const next = Object.assign({}, cur, patch);
      if (patch && patch.ai) next.ai = Object.assign({}, cur.ai, patch.ai);
      await AREA().set({ settings: next });
      return next;
    },
    async reset() {
      await AREA().remove('settings');
      return Say.settings.get();
    },
    onChange(fn) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.settings) fn(changes.settings.newValue || {});
      });
    },
  };

  Say.fmtRate = (r) => String(Math.round((Number(r) || 1) * 100) / 100) + '\u00d7';

  // ---- voices -----------------------------------------------------------
  // Only on-device English voices are offered by default. Chrome's networked
  // voices ("Google ...") report no word boundaries, so the highlight has to
  // be timed rather than exact, and they are the ones that stall on long or
  // rapidly restarted utterances.
  Say.VOICE_LANGS = ['en-GB', 'en-US'];
  Say.normLang = (l) => String(l || '').replace(/_/g, '-').trim();

  function byPreference(a, b) {
    if (!!b.localService !== !!a.localService) return b.localService ? 1 : -1;
    return Say.normLang(a.lang).localeCompare(Say.normLang(b.lang)) ||
      String(a.name).localeCompare(String(b.name));
  }

  Say.curateVoices = (voices, showAll) => {
    const list = (Array.isArray(voices) ? voices : []).slice();
    if (showAll) return list.sort(byPreference);
    const inLang = list.filter((v) => Say.VOICE_LANGS.includes(Say.normLang(v.lang)));
    const local = inLang.filter((v) => v.localService);
    return (local.length ? local : inLang).sort(byPreference);
  };

  /** The one to suggest: on-device, and en-US if there is a choice. */
  Say.recommendedVoice = (curated) =>
    curated.find((v) => v.localService && Say.normLang(v.lang) === 'en-US') ||
    curated.find((v) => v.localService) || null;

  /** Fill a <select> with the voices on offer. Returns the curated list. */
  Say.fillVoiceSelect = (sel, voices, settings) => {
    const showAll = !!(settings && settings.allVoices);
    const chosen = (settings && settings.voiceURI) || '';
    const curated = Say.curateVoices(voices, showAll);
    const rec = Say.recommendedVoice(curated);

    sel.innerHTML = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = 'System default';
    sel.appendChild(auto);

    const groups = new Map();
    for (const v of curated) {
      const lang = Say.normLang(v.lang) || 'other';
      if (!groups.has(lang)) groups.set(lang, []);
      groups.get(lang).push(v);
    }
    for (const [lang, list] of groups) {
      const g = document.createElement('optgroup');
      g.label = lang;
      for (const v of list) {
        const o = document.createElement('option');
        o.value = v.voiceURI;
        o.textContent = v.name +
          (v.localService ? '' : ' \u00b7 network') +
          (v === rec ? ' \u00b7 recommended' : '');
        g.appendChild(o);
      }
      sel.appendChild(g);
    }

    // Never silently swap a voice the user picked earlier: if it is outside
    // the curated set, show it, labelled for what it is.
    if (chosen && !curated.some((v) => v.voiceURI === chosen)) {
      const v = (voices || []).find((x) => x.voiceURI === chosen);
      const o = document.createElement('option');
      o.value = chosen;
      o.textContent = v
        ? `${v.name} \u00b7 ${Say.normLang(v.lang)} \u00b7 not recommended`
        : 'Saved voice (not installed)';
      sel.appendChild(o);
    }
    sel.value = chosen;
    if (sel.value !== chosen) sel.value = '';
    return curated;
  };

  Say.clampRate = (r) => {
    const n = Number(r);
    if (!Number.isFinite(n)) return 1;
    return Math.min(Say.MAX_RATE, Math.max(Say.MIN_RATE, Math.round(n * 100) / 100));
  };

  // ---- small utilities --------------------------------------------------
  Say.hash = (str) => {
    // FNV-1a, hex. Short, stable, good enough to fingerprint page text.
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };

  Say.throttle = (fn, ms) => {
    let last = 0, timer = null, pending = null;
    return (...args) => {
      pending = args;
      const now = Date.now();
      const wait = ms - (now - last);
      if (wait <= 0) {
        last = now; fn(...pending); pending = null;
      } else if (!timer) {
        timer = setTimeout(() => {
          timer = null; last = Date.now();
          if (pending) { fn(...pending); pending = null; }
        }, wait);
      }
    };
  };

  Say.pageKey = (url) => {
    try {
      const u = new URL(url);
      u.hash = '';
      // Strip the usual tracking noise so a shared link resumes too.
      for (const k of [...u.searchParams.keys()]) {
        if (/^(utm_|fbclid|gclid|mc_eid|ref|ref_src|igshid|si)$/i.test(k)) u.searchParams.delete(k);
      }
      return u.origin + u.pathname + (u.search || '');
    } catch { return String(url || '').split('#')[0]; }
  };

  // ---- resume store -----------------------------------------------------
  const PROGRESS_PREFIX = 'pg:';
  const PROGRESS_MAX = 300;
  let sinceGc = 0;

  Say.progress = {
    async save(url, rec) {
      const key = PROGRESS_PREFIX + Say.pageKey(url);
      rec = Object.assign({ at: Date.now() }, rec);
      await chrome.storage.local.set({ [key]: rec });
      // Trimming reads the whole of storage, and saving happens every couple
      // of seconds while reading, so do it rarely.
      if (++sinceGc >= 40) { sinceGc = 0; Say.progress._gc(); }
    },
    async load(url) {
      const key = PROGRESS_PREFIX + Say.pageKey(url);
      const got = await chrome.storage.local.get(key);
      return got[key] || null;
    },
    async clear(url) {
      await chrome.storage.local.remove(PROGRESS_PREFIX + Say.pageKey(url));
    },
    /** Remove by the key `all()` reported, which is already normalised. */
    async clearKey(key) {
      await chrome.storage.local.remove(PROGRESS_PREFIX + key);
    },
    async all() {
      const all = await chrome.storage.local.get(null);
      return Object.entries(all)
        .filter(([k]) => k.startsWith(PROGRESS_PREFIX))
        .map(([k, v]) => Object.assign({ key: k.slice(PROGRESS_PREFIX.length) }, v))
        .sort((a, b) => (b.at || 0) - (a.at || 0));
    },
    async _gc() {
      const list = await Say.progress.all();
      if (list.length <= PROGRESS_MAX) return;
      await chrome.storage.local.remove(
        list.slice(PROGRESS_MAX).map((r) => PROGRESS_PREFIX + r.key)
      );
    },
  };
})();
