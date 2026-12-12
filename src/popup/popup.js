/* screensay — popup controls. */
(() => {
  'use strict';
  const Say = globalThis.Say;
  const M = Say.MSG;
  const $ = (id) => document.getElementById(id);
  const api = (msg) => chrome.runtime.sendMessage(Object.assign({ target: Say.TARGET.SW + ':api' }, msg));

  let tab = null;
  let settings = null;
  let poll = null;
  const PDF_RE = /\.pdf(?:[?#]|$)/i;

  async function init() {
    settings = await Say.settings.get();
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    $('rate').value = settings.rate;
    $('rateOut').textContent = Say.fmtRate(settings.rate);
    $('autoScroll').checked = !!settings.autoScroll;
    $('readTables').checked = !!settings.readTables;
    $('openOptions').addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.openOptionsPage();
    });

    const url = (tab && tab.url) || '';
    const isPdf = PDF_RE.test(url) && !url.startsWith(chrome.runtime.getURL(''));
    const injectable = /^(https?|file):/i.test(url) || url.startsWith(chrome.runtime.getURL(''));

    if (isPdf) {
      $('pdfBanner').hidden = false;
      $('openPdf').addEventListener('click', async () => {
        await ensurePdfAccess(url);
        await api({ type: M.OPEN_PDF, url, tabId: tab.id });
        window.close();
      });
    }

    $('pageTitle').textContent = (tab && tab.title) || '';
    if (!injectable) {
      setStatus('screensay cannot run on this page.');
      disableAll();
    } else {
      wire();
      await loadVoices();
      await refresh(true);
      poll = setInterval(() => refresh(false), 500);
    }
    await loadRecent();
  }


  const TRANSPORT = ['prev', 'play', 'next', 'stop', 'restart', 'rescan'];

  /** Nothing here can do anything on this page: grey the lot out. */
  function disableAll() {
    // "reset" stays live on purpose: it is the way out of a stuck state.
    for (const id of TRANSPORT.concat(['rate', 'voice', 'autoScroll', 'readTables'])) {
      const el = $(id);
      if (el) el.disabled = true;
    }
  }

  /** The reader is unreachable, but speed, voice and scrolling are global
   *  settings that still apply everywhere else, so leave them usable. */
  function disableTransport() {
    for (const id of TRANSPORT) {
      const el = $(id);
      if (el) el.disabled = true;
    }
  }

  function setStatus(text) { $('status').textContent = text; }

  function wire() {
    const cmd = (c, args) => api({ type: M.READER_CMD, tabId: tab.id, cmd: c, args }).then(onResult);
    $('play').addEventListener('click', () => cmd('toggle'));
    $('prev').addEventListener('click', () => cmd('prev'));
    $('next').addEventListener('click', () => cmd('next'));
    $('stop').addEventListener('click', () => cmd('stop'));
    $('restart').addEventListener('click', () => cmd('restart'));
    $('rescan').addEventListener('click', () => { setStatus('Rescanning…'); cmd('rescan'); });

    $('rate').addEventListener('input', (e) => {
      const r = Say.clampRate(e.target.value);
      $('rateOut').textContent = Say.fmtRate(r);
    });
    $('rate').addEventListener('change', async (e) => {
      const r = Say.clampRate(e.target.value);
      await Say.settings.set({ rate: r });
      cmd('setRate', { rate: r });
    });
    $('voice').addEventListener('change', async (e) => {
      await Say.settings.set({ voiceURI: e.target.value });
      cmd('setVoice', { voiceURI: e.target.value });
      updateVoiceNote();
    });
    $('readTables').addEventListener('change', async (e) => {
      setStatus(e.target.checked ? 'Re-reading with tables…' : 'Re-reading without tables…');
      await Say.settings.set({ readTables: e.target.checked });
    });
    $('reset').addEventListener('click', async () => {
      const btn = $('reset');
      btn.disabled = true;
      btn.textContent = 'Resetting…';
      setStatus('Restarting the speech engine…');
      const res = await api({ type: M.HARD_RESET, tabId: tab.id })
        .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
      await loadVoices();
      btn.disabled = false;
      btn.textContent = 'Reset the reader';
      btn.classList.remove('accent');
      if (res && res.ok) {
        if (res.reader) {
          setStatus('Reset. Press play.');
          for (const id of TRANSPORT) { const el = $(id); if (el) el.disabled = false; }
          if (!poll) poll = setInterval(() => refresh(false), 500);
        } else {
          setStatus('Speech engine restarted. This page cannot run the reader.');
        }
      } else {
        setStatus('Reset failed' + (res && res.error ? ': ' + res.error : '.'));
      }
    });
    $('autoScroll').addEventListener('change', async (e) => {
      // The reader picks this up through storage, so it applies at once and
      // on every other open tab too.
      await Say.settings.set({ autoScroll: e.target.checked });
    });
    $('track').addEventListener('click', (e) => {
      const r = $('track').getBoundingClientRect();
      cmd('seekFraction', { f: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) });
    });
  }

  let voices = [];

  async function loadVoices() {
    const res = await api({ type: M.GET_VOICES }).catch(() => null);
    voices = (res && res.voices) || [];
    Say.fillVoiceSelect($('voice'), voices, settings);
    updateVoiceNote();
  }

  function updateVoiceNote() {
    const uri = $('voice').value;
    const v = voices.find((x) => x.voiceURI === uri);
    const note = $('voiceNote');
    if (!uri) note.textContent = voices.length ? 'your system voice' : 'no voices installed';
    else if (v && !v.localService) note.textContent = 'network · timed highlight';
    else note.textContent = 'on-device · exact highlight';
  }

  function onResult(res) {
    if (res && res.state) render(res.state);
    else if (res && res.error) setStatus(res.error);
  }

  async function refresh(ensure) {
    if (!tab) return;
    let res = null;
    try {
      res = await api({ type: M.READER_CMD, tabId: tab.id, cmd: 'state' });
    } catch { /* ignore */ }
    if (res && res.state) render(res.state);
    else if (res && res.error) {
      setStatus(res.error);
      disableTransport();
      clearInterval(poll);
      poll = null;
    }
    else if (ensure) setStatus('Loading page text…');
  }

  function render(st) {
    $('play').innerHTML = st.state === 'playing' ? '&#10074;&#10074;' : '&#9654;';
    $('fill').style.width = (st.pct * 100).toFixed(2) + '%';
    $('pct').textContent = st.total ? Math.round(st.pct * 100) + '%' : '';
    const bits = [];
    if (st.error) bits.push(st.error);
    else if (!st.ready) bits.push('No readable text found');
    else if (st.state === 'playing') bits.push('Reading');
    else if (st.state === 'paused') bits.push('Paused');
    else if (st.state === 'ended') bits.push('Finished');
    else bits.push('Ready');
    if (st.ready) bits.push(`block ${st.blockIndex + 1} of ${st.blockCount}`);
    if (st.state === 'playing' && st.sync === 'estimated') bits.push('timed sync');
    setStatus(bits.join(' · '));
    const broken = !!st.error;
    $('reset').classList.toggle('accent', broken);
    $('hint').textContent = broken
      ? 'Stuck? "Reset the reader" restarts the speech engine. Your settings and saved places are kept.'
      : 'Click any word on the page to start from there. Alt+R plays or pauses.';
    if (st.rate != null && document.activeElement !== $('rate')) {
      $('rate').value = st.rate;
      $('rateOut').textContent = Say.fmtRate(st.rate);
    }
  }

  async function ensurePdfAccess(url) {
    try {
      const origin = new URL(url).origin + '/*';
      const has = await chrome.permissions.contains({ origins: [origin] });
      if (!has) await chrome.permissions.request({ origins: [origin] });
    } catch { /* file:// and the like: the viewer falls back to a file picker */ }
  }

  async function loadRecent() {
    const list = (await Say.progress.all())
      .filter((r) => r.pct > 0.02 && r.pct < 0.98 && /^(https?|chrome-extension):/i.test(r.url || ''))
      .slice(0, 5);
    if (!list.length) { $('recent').hidden = true; return; }
    const ul = $('recentList');
    ul.innerHTML = '';
    for (const r of list) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = '#';
      const t = document.createElement('span');
      t.className = 't';
      t.textContent = r.title || r.key;
      const p = document.createElement('span');
      p.className = 'p';
      p.textContent = Math.round((r.pct || 0) * 100) + '%';
      a.append(t, p);
      a.title = r.url || r.key;

      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '\u00d7';
      del.title = 'Forget this page';
      del.setAttribute('aria-label', 'Forget ' + (r.title || r.key));
      del.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        await Say.progress.clearKey(r.key);
        li.remove();
        if (!ul.children.length) $('recent').hidden = true;
      });
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const target = r.url || ('https://' + r.key);
        // A remembered PDF goes back to the reader, not to Chrome's viewer,
        // so the saved position still means something.
        if (PDF_RE.test(target) && /^https?:/i.test(target)) {
          api({ type: M.OPEN_PDF, url: target });
        } else {
          chrome.tabs.create({ url: target });
        }
        window.close();
      });
      li.append(a, del);
      ul.appendChild(li);
    }
  }

  window.addEventListener('unload', () => { if (poll) clearInterval(poll); });
  init().catch((e) => setStatus(String(e && e.message || e)));
})();
