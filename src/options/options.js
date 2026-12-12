/* screensay — settings page. */
(() => {
  'use strict';
  const Say = globalThis.Say;
  const M = Say.MSG;
  const $ = (id) => document.getElementById(id);
  const api = (msg) => chrome.runtime.sendMessage(Object.assign({ target: Say.TARGET.SW + ':api' }, msg));

  const BOOLS = [
    'highlightWord', 'highlightSentence', 'autoScroll', 'showHud', 'clickToStart',
    'mainContentOnly', 'skipBoilerplate', 'readTables', 'skipCode', 'resume', 'autoResume',
    'allVoices',
  ];
  const RANGES = ['rate', 'pitch', 'volume'];
  const ALL_ORIGINS = ['http://*/*', 'https://*/*'];

  let settings = null;
  let voices = [];

  async function init() {
    settings = await Say.settings.get();
    for (const id of BOOLS) $(id).checked = !!settings[id];
    for (const id of RANGES) { $(id).value = settings[id]; syncOut(id); }
    $('wordColor').value = settings.wordColor;
    $('wordTextColor').value = settings.wordTextColor;
    $('sentenceColor').value = settings.sentenceColor;
    $('chunkChars').value = settings.chunkChars;
    $('pdfAutoOpen').checked = !!settings.pdfAutoOpen;
    $('aiEnabled').checked = !!settings.ai.enabled;
    $('aiProvider').value = settings.ai.provider || 'gemini';
    $('aiModel').value = settings.ai.model || '';
    $('aiKey').value = settings.ai.apiKey || '';
    updateAiNotes();

    $('allSites').checked = await chrome.permissions.contains({ origins: ALL_ORIGINS }).catch(() => false);

    await loadVoices();
    await refreshCounts();

    for (const id of RANGES) $(id).addEventListener('input', () => syncOut(id));
    $('aiProvider').addEventListener('change', updateAiNotes);
    $('allVoices').addEventListener('change', async () => {
      settings = await Say.settings.set({ allVoices: $('allVoices').checked });
      await loadVoices();
    });
    $('save').addEventListener('click', save);
    $('reset').addEventListener('click', reset);
    $('preview').addEventListener('click', preview);
    $('clearProgress').addEventListener('click', clearProgress);
    $('clearAiCache').addEventListener('click', clearAiCache);
    $('openViewer').addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('src/pdf/viewer.html') });
    });
    $('allSites').addEventListener('change', onAllSites);
    $('pdfAutoOpen').addEventListener('change', onPdfAutoOpen);

    // Live-apply everything except the AI key, so tweaking colours is instant.
    for (const el of document.querySelectorAll('input, select')) {
      if (el.id === 'aiKey') continue;
      el.addEventListener('change', () => { if (el.id !== 'allSites' && el.id !== 'pdfAutoOpen') save(true); });
    }
  }

  function syncOut(id) {
    const out = $(id + 'Out');
    if (!out) return;
    const v = Number($(id).value);
    out.textContent = id === 'rate' ? v.toFixed(2).replace(/0$/, '') + '×' : v.toFixed(2);
  }

  async function loadVoices() {
    const res = await api({ type: M.GET_VOICES }).catch(() => null);
    voices = (res && res.voices) || [];
    const curated = Say.fillVoiceSelect($('voiceURI'), voices, settings);
    $('voiceNote').textContent = !voices.length
      ? 'No voices found. Install system voices, then reopen this page.'
      : curated.length
        ? 'On-device voices report exact word boundaries. Network voices do not, so the highlight is timed from the speech rate.'
        : 'No on-device English voices found. Tick "show every installed voice" to use another one.';
  }

  function updateAiNotes() {
    const p = $('aiProvider').value;
    $('aiModel').placeholder = Say.AI_DEFAULT_MODEL[p] || '';
    $('aiModelNote').textContent = 'Leave blank for ' + (Say.AI_DEFAULT_MODEL[p] || 'the default') + '.';
    $('aiPermNote').textContent = p === 'anthropic'
      ? 'Requests go to api.anthropic.com. Usage is billed to your own key.'
      : 'Requests go to generativelanguage.googleapis.com. Usage is billed to your own key.';
  }

  function aiOrigin(provider) {
    return provider === 'anthropic'
      ? 'https://api.anthropic.com/*'
      : 'https://generativelanguage.googleapis.com/*';
  }

  async function save(quiet) {
    const patch = {};
    for (const id of BOOLS) patch[id] = $(id).checked;
    for (const id of RANGES) patch[id] = Number($(id).value);
    patch.rate = Say.clampRate(patch.rate);
    patch.voiceURI = $('voiceURI').value;
    patch.wordColor = $('wordColor').value;
    patch.wordTextColor = $('wordTextColor').value;
    patch.sentenceColor = $('sentenceColor').value.trim() || Say.DEFAULTS.sentenceColor;
    patch.chunkChars = Math.min(600, Math.max(80, Number($('chunkChars').value) || 240));
    patch.ai = {
      enabled: $('aiEnabled').checked,
      provider: $('aiProvider').value,
      model: $('aiModel').value.trim(),
      apiKey: $('aiKey').value.trim(),
    };

    if (patch.ai.enabled && patch.ai.apiKey) {
      const origin = aiOrigin(patch.ai.provider);
      const has = await chrome.permissions.contains({ origins: [origin] });
      if (!has) {
        const ok = await chrome.permissions.request({ origins: [origin] }).catch(() => false);
        if (!ok) {
          patch.ai.enabled = false;
          $('aiEnabled').checked = false;
          toast('Permission declined — AI cleanup stays off');
        }
      }
    }

    settings = await Say.settings.set(patch);
    if (!quiet) toast('Saved');
  }

  async function reset() {
    if (!confirm('Reset every screensay setting to its default?')) return;
    settings = await Say.settings.reset();
    await init();
    toast('Reset to defaults');
  }

  async function onAllSites(e) {
    if (e.target.checked) {
      const ok = await chrome.permissions.request({ origins: ALL_ORIGINS }).catch(() => false);
      e.target.checked = !!ok;
    } else {
      await chrome.permissions.remove({ origins: ALL_ORIGINS }).catch(() => {});
      e.target.checked = false;
      $('pdfAutoOpen').checked = false;
      await Say.settings.set({ pdfAutoOpen: false });
    }
  }

  async function onPdfAutoOpen(e) {
    if (e.target.checked) {
      const ok = await chrome.permissions.request({
        permissions: ['webNavigation'],
        origins: ALL_ORIGINS,
      }).catch(() => false);
      if (!ok) { e.target.checked = false; toast('Permission declined'); return; }
      $('allSites').checked = true;
    }
    await Say.settings.set({ pdfAutoOpen: e.target.checked });
    toast(e.target.checked ? 'PDF links will open in screensay' : 'PDF interception off');
  }

  async function preview() {
    const btn = $('preview');
    btn.disabled = true;
    btn.textContent = 'Testing…';
    await save(true);
    const sample = 'This is how the selected voice sounds at the current speed.';
    let heardWord = false;
    const listener = (msg) => {
      if (msg && msg.target === Say.TARGET.SW && msg.type === M.EV_WORD) heardWord = true;
    };
    chrome.runtime.onMessage.addListener(listener);
    const port = chrome.runtime.connect({ name: 'screensay-reader' });
    port.postMessage({
      type: M.ENGINE_CONFIG,
      voiceURI: settings.voiceURI,
      rate: settings.rate, pitch: settings.pitch, volume: settings.volume,
    });
    port.postMessage({
      type: M.ENGINE_SPEAK, reset: true, gen: 1,
      items: [{ id: 0, gen: 1, text: sample, offset: 0 }],
    });
    setTimeout(() => {
      chrome.runtime.onMessage.removeListener(listener);
      try { port.disconnect(); } catch {}
      $('previewNote').textContent = heardWord
        ? 'This voice reports word boundaries: highlighting will be exact.'
        : 'No word boundaries from this voice: highlighting will be timed from speech rate.';
      btn.disabled = false;
      btn.textContent = 'Test voice';
    }, 3500);
  }

  async function refreshCounts() {
    const list = await Say.progress.all();
    $('progressCount').textContent = list.length
      ? `${list.length} page${list.length === 1 ? '' : 's'} remembered`
      : 'nothing saved yet';
    const all = await chrome.storage.local.get(null);
    const n = Object.keys(all).filter((k) => k.startsWith('ai:')).length;
    $('aiCacheCount').textContent = n ? `${n} page${n === 1 ? '' : 's'} cached` : 'empty';
  }

  async function clearProgress() {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('pg:')));
    await refreshCounts();
    toast('Saved positions cleared');
  }

  async function clearAiCache() {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('ai:')));
    await refreshCounts();
    toast('Cleanup cache cleared');
  }

  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  init().catch((e) => toast(String((e && e.message) || e)));
})();
