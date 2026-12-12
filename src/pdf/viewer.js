/* screensay: PDF reader.
 *
 * Chrome's built-in PDF viewer is a closed plugin that extensions cannot read,
 * so PDFs get their own viewer built on pdf.js. Text is taken from the PDF's
 * own text items (never OCR), running headers and footers are detected by
 * position plus repetition across pages, and a purpose-built text layer keeps
 * a one-to-one mapping from every spoken word back to its glyphs. */

import * as pdfjs from '../../vendor/pdf.min.mjs';

const Say = globalThis.Say;
const M = Say.MSG;
const $ = (id) => document.getElementById(id);
const PT = Say.pdftext;

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdf.worker.min.mjs');
const RESOURCES = {
  cMapUrl: chrome.runtime.getURL('vendor/cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: chrome.runtime.getURL('vendor/standard_fonts/'),
};

const MAX_RENDERED = 24;    // canvases kept alive at once

const state = {
  pdf: null,
  pages: [],          // per page: {num, vp1, entries, lines, el, canvas, textLayer, spans, rendered, scale}
  scale: 1.25,
  reader: null,
  settings: null,
  docName: '',
  sourceUrl: '',
  renderedOrder: [],
  userZoom: false,   // the reader set the zoom by hand
};

// ---------------------------------------------------------------- utilities
function toast(msg, ms) {
  const el = $('status');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  if (ms !== 0) toast._t = setTimeout(() => el.classList.remove('show'), ms || 3200);
}

function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return `rgba(255, 176, 46, ${alpha})`;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// ----------------------------------------------------------- rendering
function pageWidthFor(vp1) {
  return Math.floor(vp1.width * state.scale);
}

function layoutPages() {
  const host = $('pages');
  host.textContent = '';
  for (const p of state.pages) {
    const vp = p.vp1;
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.page = String(p.num);
    el.style.width = pageWidthFor(vp) + 'px';
    el.style.height = Math.floor(vp.height * state.scale) + 'px';
    const ph = document.createElement('div');
    ph.className = 'ph';
    ph.textContent = 'Page ' + p.num;
    el.appendChild(ph);
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = p.num;
    el.appendChild(num);
    host.appendChild(el);
    p.el = el;
    p.canvas = null;
    p.textLayer = null;
    p.spans = null;
    p.rendered = false;
  }
  state.renderedOrder = [];
  observePages();
}

let observer = null;
function observePages() {
  if (observer) observer.disconnect();
  observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const num = Number(e.target.dataset.page);
      const p = state.pages[num - 1];
      if (!p) continue;
      if (e.isIntersecting) renderPage(p).catch(() => {});
    }
    updatePageNumber();
  }, { root: $('viewer'), rootMargin: '600px 0px' });
  for (const p of state.pages) observer.observe(p.el);
}

async function renderPage(p) {
  if (p.rendered || p.rendering) return;
  p.rendering = true;
  try {
    const page = await state.pdf.getPage(p.num);
    const vp = page.getViewport({ scale: state.scale });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = Math.floor(vp.width) + 'px';
    canvas.style.height = Math.floor(vp.height) + 'px';
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.scale(dpr, dpr);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const ph = p.el.querySelector('.ph');
    if (ph) ph.remove();
    p.el.insertBefore(canvas, p.el.firstChild);
    p.canvas = canvas;
    p.rendered = true;
    ensureTextLayer(p);
    state.renderedOrder.push(p.num);
    trimRendered();
  } catch (err) {
    if (err && err.name !== 'RenderingCancelledException') console.warn('[screensay] page render', p.num, err);
  } finally {
    p.rendering = false;
  }
}

/** Free the oldest canvases so a long document does not grow without bound.
 *  The page the reader is speaking from is always kept. */
function trimRendered() {
  const keep = currentReaderPage();
  while (state.renderedOrder.length > MAX_RENDERED) {
    const idx = state.renderedOrder.findIndex((n) => n !== keep);
    if (idx < 0) break;                       // nothing left that we may drop
    const [num] = state.renderedOrder.splice(idx, 1);
    const p = state.pages[num - 1];
    if (!p || !p.canvas) continue;
    p.canvas.remove();
    p.canvas = null;
    p.rendered = false;
    const ph = document.createElement('div');
    ph.className = 'ph';
    ph.textContent = 'Page ' + p.num;
    p.el.insertBefore(ph, p.el.firstChild);
  }
}

function currentReaderPage() {
  const r = state.reader;
  if (!r || !r.ready) return 0;
  const tok = r.tokens[r.cursor];
  const bl = tok && r.blocks[tok.bi];
  const piece = bl && bl.pieces && bl.pieces[0];
  return piece ? piece.page : 0;
}

/** Build the text layer for a page: one absolutely positioned span per text
 *  item, matched to the canvas glyph box, invisible but selectable. */
function ensureTextLayer(p) {
  if (p.textLayer && p.textLayerScale === state.scale) return p.textLayer;
  if (p.textLayer) { p.textLayer.remove(); p.textLayer = null; }
  if (!p.entries || !p.entries.length) return null;

  const viewport = p.vp1.clone ? p.vp1.clone({ scale: state.scale }) : null;
  const vpTransform = viewport
    ? viewport.transform
    : [state.scale, 0, 0, -state.scale, 0, p.vp1.height * state.scale];

  const layer = document.createElement('div');
  layer.className = 'textLayer';
  const spans = new Map();
  const measure = [];

  for (const e of p.entries) {
    if (!e.str) continue;
    const tx = pdfjs.Util.transform(vpTransform, e.transform);
    const angle = Math.atan2(tx[1], tx[0]);
    const style = (p.styles && p.styles[e.fontName]) || null;
    const fontHeight = Math.hypot(tx[2], tx[3]);
    const ascent = style && typeof style.ascent === 'number' && style.ascent > 0 ? style.ascent : 0.8;
    const fontAscent = fontHeight * ascent;

    const span = document.createElement('span');
    span.textContent = e.str;
    span.style.fontSize = fontHeight.toFixed(2) + 'px';
    span.style.fontFamily = (style && style.fontFamily) || 'sans-serif';
    if (angle === 0) {
      span.style.left = tx[4].toFixed(2) + 'px';
      span.style.top = (tx[5] - fontAscent).toFixed(2) + 'px';
    } else {
      span.style.left = (tx[4] + fontAscent * Math.sin(angle)).toFixed(2) + 'px';
      span.style.top = (tx[5] - fontAscent * Math.cos(angle)).toFixed(2) + 'px';
      span.style.transform = `rotate(${(angle * 180) / Math.PI}deg)`;
    }
    layer.appendChild(span);
    spans.set(e.i, span);
    if (e.w > 0 && angle === 0) measure.push([span, e.w * state.scale]);
  }

  p.el.appendChild(layer);
  // One batched read, then one batched write: no layout thrash.
  const sizes = measure.map(([span]) => span.getBoundingClientRect().width);
  measure.forEach(([span, want], k) => {
    const got = sizes[k];
    if (got > 0.5 && want > 0.5) {
      const sx = want / got;
      if (sx > 0.05 && sx < 20) {
        span.style.transform = `scaleX(${sx.toFixed(4)})`;
      }
    }
  });

  p.textLayer = layer;
  p.textLayerScale = state.scale;
  p.spans = spans;
  return layer;
}

function resolvePiece(piece) {
  const p = state.pages[piece.page - 1];
  if (!p) return null;
  if (!p.spans || p.textLayerScale !== state.scale) ensureTextLayer(p);
  const span = p.spans && p.spans.get(piece.item);
  if (!span || !span.firstChild) return null;
  return { node: span.firstChild };
}

// ----------------------------------------------------------- document load
async function openDocument(source, name) {
  $('splash').hidden = true;
  toast('Reading document…', 0);
  try {
    const task = pdfjs.getDocument(Object.assign({}, RESOURCES, source));
    task.onPassword = (callback, reason) => {
      const pw = prompt(reason === 1 ? 'This PDF needs a password:' : 'That password was wrong. Try again:');
      if (pw == null) { task.destroy(); toast('Cancelled'); return; }
      callback(pw);
    };
    state.pdf = await task.promise;
  } catch (err) {
    return onLoadError(err);
  }

  state.docName = name || 'document.pdf';
  $('docName').textContent = state.docName;
  document.title = state.docName + ' - screensay';
  $('pageCount').textContent = '/ ' + state.pdf.numPages;
  $('pageNum').max = String(state.pdf.numPages);

  const total = Math.min(state.pdf.numPages, 1500);
  state.pages = [];
  for (let n = 1; n <= total; n++) {
    const page = await state.pdf.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const entries = PT.entriesFor(tc, vp1);
    const rec = { num: n, vp1, entries, styles: tc.styles, lines: PT.linesFor(entries) };
    state.pages.push(rec);
    if (n % 10 === 0 || n === total) toast(`Reading text… page ${n} of ${total}`, 0);
  }

  const droppedFurniture = PT.markFurniture(state.pages);
  const blocks = PT.buildBlocks(state.pages, state.settings);

  fitWidth();
  layoutPages();
  state.reader.setBlocks(blocks);

  const chars = blocks.reduce((n, b) => n + b.text.length, 0);
  if (!blocks.length) {
    toast('No text layer in this PDF. It is probably a scan, which needs OCR.', 7000);
  } else {
    toast(
      `${state.pdf.numPages} page${state.pdf.numPages === 1 ? '' : 's'}, ` +
      `${blocks.length} paragraphs, ${(chars / 1000).toFixed(1)}k characters` +
      (droppedFurniture ? ` · ${droppedFurniture} header/footer lines skipped` : '')
    );
  }

  const saved = await state.reader.savedPosition();
  if (saved && saved.gi > 2) {
    state.reader.seekToken(saved.gi, false);
    scrollToReader();
    toast(`Resuming at ${Math.round((saved.gi / Math.max(1, state.reader.total)) * 100)}%`);
  }
}

function onLoadError(err) {
  const msg = String((err && err.message) || err);
  $('splash').hidden = false;
  const permissionish = /fetch|CORS|Failed|NetworkError|Unexpected server response|Missing PDF/i.test(msg);
  $('splashMsg').textContent = permissionish
    ? 'Could not fetch that PDF. screensay needs permission for the site it lives on, or you can open the file directly.'
    : 'Could not open that PDF: ' + msg;
  const grant = $('grant');
  if (permissionish && /^https?:/i.test(state.sourceUrl)) {
    grant.hidden = false;
    grant.onclick = async () => {
      try {
        const origin = new URL(state.sourceUrl).origin + '/*';
        const ok = await chrome.permissions.request({ origins: [origin] });
        if (ok) location.reload();
      } catch (e) { toast(String(e.message || e)); }
    };
  } else {
    grant.hidden = true;
  }
  toast('');
  $('status').classList.remove('show');
}

function fitWidth() {
  const first = state.pages[0];
  if (!first) return;
  const avail = $('viewer').clientWidth - 48;
  const s = avail / first.vp1.width;
  state.scale = Math.max(0.4, Math.min(2.2, Math.round(s * 20) / 20));
  $('zoomLabel').textContent = Math.round(state.scale * 100) + '%';
}

function setZoom(delta) {
  const next = Math.max(0.4, Math.min(4, Math.round((state.scale + delta) * 20) / 20));
  if (next === state.scale) return;
  // Re-laying out replaces every page element, so the scroll offset would
  // point at a different page afterwards. Hold on to the page in view.
  const anchor = Number($('pageNum').value) || 1;
  state.scale = next;
  state.userZoom = true;
  $('zoomLabel').textContent = Math.round(state.scale * 100) + '%';
  layoutPages();
  // Rebuild the highlight against the new text layer, but without letting
  // auto-scroll pull the view back to the spoken word.
  if (state.reader) state.reader.refreshHighlight(false);
  goToPage(anchor, 'auto');
}

function updatePageNumber() {
  const viewer = $('viewer');
  const mid = viewer.scrollTop + viewer.clientHeight * 0.35;
  let best = 1;
  for (const p of state.pages) {
    if (!p.el) continue;
    if (p.el.offsetTop <= mid) best = p.num; else break;
  }
  if (document.activeElement !== $('pageNum')) $('pageNum').value = String(best);
}

function goToPage(n, behavior) {
  const p = state.pages[Math.max(1, Math.min(state.pages.length, n)) - 1];
  if (!p || !p.el) return;
  $('viewer').scrollTo({ top: p.el.offsetTop - 12, behavior: behavior || 'smooth' });
}

function scrollToReader() {
  const n = currentReaderPage();
  if (n) goToPage(n);
}

// ----------------------------------------------------------- wiring
async function init() {
  state.settings = await Say.settings.get();
  const params = new URLSearchParams(location.search);
  state.sourceUrl = params.get('file') || '';

  state.reader = new Say.Reader({
    doc: document,
    pageUrl: state.sourceUrl || 'pdf:' + (params.get('name') || 'local'),
    scroller: $('viewer'),
    resolvePiece,
    settings: Object.assign({}, state.settings, {
      // Translucent over the canvas, so the real glyphs stay visible.
      wordColor: hexToRgba(state.settings.wordColor, 0.55),
      wordTextColor: 'transparent',
      sentenceColor: hexToRgba(state.settings.wordColor, 0.14),
    }),
    onState: onReaderState,
  });

  Say.settings.onChange((s) => {
    state.settings = Object.assign({}, Say.DEFAULTS, s);
    state.reader.applySettings(Object.assign({}, state.settings, {
      wordColor: hexToRgba(state.settings.wordColor, 0.55),
      wordTextColor: 'transparent',
      sentenceColor: hexToRgba(state.settings.wordColor, 0.14),
    }));
  });

  wireToolbar();
  await loadVoices();
  wirePageEvents();

  if (state.sourceUrl) {
    const name = decodeURIComponent(state.sourceUrl.split('/').pop() || 'document.pdf').split('?')[0];
    await openDocument({ url: state.sourceUrl }, name);
  }
}

// A test hook, so the viewer's internals can be inspected from automation.
if (new URLSearchParams(location.search).get('sstest') === '1') {
  globalThis.__screensayViewer = state;
}

function wireToolbar() {
  const r = () => state.reader;
  $('play').addEventListener('click', () => r().toggle());
  $('prev').addEventListener('click', () => r().seekSentence(-1));
  $('next').addEventListener('click', () => r().seekSentence(1));
  $('slower').addEventListener('click', () => bumpRate(-0.25));
  $('faster').addEventListener('click', () => bumpRate(0.25));
  $('voice').addEventListener('change', (e) => Say.settings.set({ voiceURI: e.target.value }));
  $('zoomIn').addEventListener('click', () => setZoom(0.2));
  $('zoomOut').addEventListener('click', () => setZoom(-0.2));
  $('pageUp').addEventListener('click', () => goToPage(Number($('pageNum').value) - 1));
  $('pageDown').addEventListener('click', () => goToPage(Number($('pageNum').value) + 1));
  $('pageNum').addEventListener('change', (e) => goToPage(Number(e.target.value)));
  $('progress').addEventListener('click', (e) => {
    const rect = $('progress').getBoundingClientRect();
    r().seekFraction(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)));
    scrollToReader();
  });

  const pick = () => $('filePicker').click();
  $('openFile').addEventListener('click', pick);
  $('openFile2').addEventListener('click', pick);
  $('filePicker').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    state.sourceUrl = '';
    state.reader.pageUrl = 'pdf:' + file.name + ':' + file.size;
    await openDocument({ data: new Uint8Array(buf) }, file.name);
  });

  $('viewer').addEventListener('scroll', Say.throttle(updatePageNumber, 150));
}

function wirePageEvents() {
  document.addEventListener('click', (e) => {
    if (!state.settings.clickToStart || !state.reader.ready) return;
    if (e.target.closest('#toolbar, #splash, #status')) return;
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed) return;
    state.reader.startFromPoint(e.clientX, e.clientY, true);
  }, true);

  document.addEventListener('keydown', (e) => {
    // A focused toolbar button already answers Space itself, so handling it
    // here as well would toggle playback twice and cancel out.
    const inField = e.target && e.target.closest &&
      e.target.closest('input, select, textarea, button, [contenteditable]');
    if (e.key === ' ' && !inField) {
      e.preventDefault();
      state.reader.toggle();
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    let handled = true;
    switch (e.key) {
      case 'ArrowRight': state.reader.seekSentence(1); break;
      case 'ArrowLeft': state.reader.seekSentence(-1); break;
      case 'ArrowUp': bumpRate(0.25); break;
      case 'ArrowDown': bumpRate(-0.25); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  });

  window.addEventListener('pagehide', () => state.reader && state.reader._saveNow());
  window.addEventListener('resize', Say.throttle(() => {
    // A zoom the reader chose is theirs to keep: only the automatic fit
    // follows the window.
    if (!state.pages.length || state.userZoom) return;
    const before = state.scale;
    const anchor = Number($('pageNum').value) || 1;
    fitWidth();
    if (before === state.scale) return;
    layoutPages();
    if (state.reader) state.reader.refreshHighlight(false);
    goToPage(anchor, 'auto');
  }, 300));

  // The popup, keyboard shortcuts and context menu talk to the reader here
  // exactly as they do on a normal page.
  chrome.runtime.onMessage.addListener((msg, _s, respond) => {
    if (!msg || msg.target !== Say.TARGET.READER) return;
    if (msg.type === 'ping') { respond({ pong: true, state: state.reader.snapshot() }); return; }
    if (msg.type !== M.READER_CMD) return;
    const r = state.reader;
    const map = {
      toggle: () => r.toggle(), play: () => r.play(), pause: () => r.pause(),
      stop: () => r.stop(), next: () => r.seekSentence(1), prev: () => r.seekSentence(-1),
      reset: () => { r.stop(); r.reconnect(); },
      restart: () => r.seekToken(0, true), state: () => true,
      rescan: () => true,
      setRate: () => Say.settings.set({ rate: Say.clampRate(msg.args && msg.args.rate) }),
      setVoice: () => Say.settings.set({ voiceURI: (msg.args && msg.args.voiceURI) || '' }),
      seekFraction: () => { r.seekFraction(Number(msg.args && msg.args.f) || 0); scrollToReader(); },
      readSelection: () => false,
      readFromContextPoint: () => false,
    };
    const fn = map[msg.cmd];
    const ok = fn ? fn() : false;
    respond({ ok: ok !== false, state: r.snapshot() });
    return true;
  });
}

function bumpRate(d) {
  const next = Say.clampRate((state.settings.rate || 1) + d);
  Say.settings.set({ rate: next });
}

async function loadVoices() {
  const res = await chrome.runtime.sendMessage({
    target: Say.TARGET.SW + ':api', type: M.GET_VOICES,
  }).catch(() => null);
  Say.fillVoiceSelect($('voice'), (res && res.voices) || [], state.settings);
}

function onReaderState(st) {
  $('play').innerHTML = st.state === 'playing' ? '&#10074;&#10074;' : '&#9654;';
  $('rateOut').textContent = String(st.rate).replace(/\.0+$/, '') + '×';
  $('progressFill').style.width = (st.pct * 100).toFixed(2) + '%';
  if (st.state === 'playing') {
    const n = currentReaderPage();
    const p = n && state.pages[n - 1];
    if (p && !p.rendered) renderPage(p).catch(() => {});
  }
}

init().catch((err) => {
  console.error('[screensay]', err);
  toast('Viewer failed to start: ' + ((err && err.message) || err), 8000);
});
