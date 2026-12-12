/* End-to-end: loads the packed extension into Chrome and exercises the real
 * plumbing -- service worker, offscreen engine, content-script injection and
 * the PDF viewer -- rather than the core modules in isolation. */
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChromeForTesting } from './chrome.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CONTENT_FILES = ['src/common/const.js', 'src/core/tokenize.js', 'src/core/extract.js',
  'src/core/highlight.js', 'src/core/reader.js', 'src/content/content.js'];


let pass = 0, fail = 0; const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; failures.push(name); console.log('  ✗ ' + name + (detail ? '\n      ' + detail : '')); }
}

/** Copy the extension and grant host access, which a real user grants from
 *  the popup or the options page. */
function stageExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screensay-e2e-'));
  fs.cpSync(ROOT, dir, {
    recursive: true,
    filter: (src) => !/node_modules|\.git($|\/)/.test(src),
  });
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  mf.host_permissions = ['<all_urls>'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));
  return dir;
}

const extDir = stageExtension();
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'article.html';
  const file = path.resolve(path.join(HERE, 'fixtures'), rel);
  if (!file.startsWith(path.join(HERE, 'fixtures')) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': rel.endsWith('.pdf') ? 'application/pdf' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'screensay-profile-'));
const browser = await puppeteer.launch({
  executablePath: findChromeForTesting(),
  headless: true,
  userDataDir: profile,
  args: [
    '--no-sandbox', '--disable-dev-shm-usage', '--mute-audio',
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
  ],
});

try {
  // ---- the service worker has to come up at all -----------------------
  let swTarget = null;
  for (let i = 0; i < 60 && !swTarget; i++) {
    swTarget = browser.targets().find(
      (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://')
    );
    if (!swTarget) await new Promise((r) => setTimeout(r, 250));
  }
  console.log('\nService worker');
  check('service worker registered', !!swTarget, browser.targets().map((t) => t.type() + ' ' + t.url()).join('\n'));
  if (!swTarget) throw new Error('no service worker');

  const extId = new URL(swTarget.url()).host;
  const sw = await swTarget.worker();
  const swInfo = await sw.evaluate(() => ({
    hasYZ: typeof Say === 'object',
    hasAiClean: typeof Say.aiClean === 'function',
    msgKeys: Object.keys(Say.MSG).length,
  }));
  check('shared module loaded in the worker', swInfo.hasYZ && swInfo.msgKeys > 10, JSON.stringify(swInfo));
  check('AI cleanup module loaded', swInfo.hasAiClean);

  // ---- offscreen speech engine ----------------------------------------
  // A worker cannot message itself, so call its own relay directly -- the
  // same function the popup's request lands in.
  const voices = await sw.evaluate(async () => {
    let res = null, error = null;
    try { res = await toEngine({ type: Say.MSG.GET_VOICES }); }
    catch (e) { error = String(e && e.message); }
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return { voices: (res && res.voices) || [], offscreen: contexts.length, error };
  });
  console.log('\nOffscreen speech engine');
  check('offscreen document created on demand', voices.offscreen === 1, JSON.stringify(voices));
  check('voice list request answered', Array.isArray(voices.voices), JSON.stringify(voices));
  console.log(`      (headless Chrome exposes ${voices.voices.length} voices)`);

  // ---- content script injection and reading ---------------------------
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('   [page error]', e.message));
  await page.goto(origin + '/article.html', { waitUntil: 'domcontentloaded' });
  const tabId = await sw.evaluate(async (url) => {
    const [t] = await chrome.tabs.query({ url });
    return t ? t.id : null;
  }, origin + '/article.html');

  console.log('\nContent script');
  check('found the tab from the worker', tabId != null);
  const injected = await sw.evaluate(async (id) => {
    const res = await chrome.tabs.sendMessage(id, { target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd: 'state' })
      .catch(() => null);
    if (res) return { already: true, res };
    await chrome.scripting.executeScript({
      target: { tabId: id },
      files: [
        'src/common/const.js', 'src/core/tokenize.js', 'src/core/extract.js',
        'src/core/highlight.js', 'src/core/reader.js', 'src/content/content.js',
      ],
    });
    return { already: false };
  }, tabId);
  check('injected without error', !!injected, JSON.stringify(injected));

  await new Promise((r) => setTimeout(r, 1200));
  const pageState = await sw.evaluate(async (id) => {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: id },
      world: 'ISOLATED',
      func: () => {
        const app = globalThis.__screensayApp;
        if (!app) return { app: false };
        const r = app.reader;
        return {
          app: true,
          total: r.total,
          blocks: r.blocks.length,
          hud: !!document.querySelector('[data-screensay-ui="hud"]'),
          highlightRegistered: !!(CSS.highlights && CSS.highlights.get('screensay-word')),
          firstBlock: r.blocks[0] && r.blocks[0].text.slice(0, 40),
          hudInMainWorld: false,
        };
      },
    });
    return res && res.result;
  }, tabId);
  // The control bar must be in the page's own DOM, not just the isolated world.
  const hudVisible = await page.evaluate(() =>
    !!document.querySelector('[data-screensay-ui="hud"]'));
  check('reader booted in the page', pageState.app, JSON.stringify(pageState));
  check('built a text model', pageState.total > 150, JSON.stringify(pageState));
  check('drew the on-page control bar', pageState.hud && hudVisible,
    `isolated=${pageState.hud} page=${hudVisible}`);
  check('registered the custom highlights', pageState.highlightRegistered);

  const cmd = await sw.evaluate(async (id) => {
    const a = await chrome.tabs.sendMessage(id, { target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd: 'state' });
    const b = await chrome.tabs.sendMessage(id, { target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd: 'next' });
    return { a, b };
  }, tabId);
  check('worker can drive the reader', cmd.a && cmd.a.state && cmd.a.state.ready, JSON.stringify(cmd.a));
  check('sentence seek moves the cursor', cmd.b && cmd.b.state.cursor > 0, JSON.stringify(cmd.b && cmd.b.state));

  // ---- real speech, real word events ----------------------------------
  console.log('\nSpeech and word sync');
  const spoke = await sw.evaluate(async (id) => {
    const list = await toEngine({ type: Say.MSG.GET_VOICES });
    const voices = (list && list.voices) || [];
    const local = voices.find((v) => v.localService && /^en/i.test(v.lang)) ||
      voices.find((v) => /^en/i.test(v.lang));
    await Say.settings.set({ voiceURI: local ? local.voiceURI : '', rate: 2 });
    await new Promise((r) => setTimeout(r, 400));
    const ask = (cmd, args) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd, args,
    });
    await ask('restart');
    const samples = [];
    for (let i = 0; i < 28; i++) {
      await new Promise((r) => setTimeout(r, 220));
      const res = await ask('state').catch(() => null);
      if (res && res.state) {
        samples.push({
          c: res.state.cursor, st: res.state.state,
          sync: res.state.sync, w: res.state.word, rate: res.state.rate,
        });
      }
    }
    // Pause, confirm it stays put, then resume and confirm it moves again.
    await ask('pause');
    await new Promise((r) => setTimeout(r, 400));
    const p1 = (await ask('state')).state.cursor;
    await new Promise((r) => setTimeout(r, 700));
    const p2 = (await ask('state')).state.cursor;
    const pausedState = (await ask('state')).state.state;
    await ask('play');
    await new Promise((r) => setTimeout(r, 1400));
    const afterResume = (await ask('state')).state.cursor;
    await ask('stop');
    const stopped = (await ask('state')).state.state;
    return {
      voice: local ? local.name + ' (' + (local.localService ? 'on-device' : 'network') + ')' : 'default',
      samples, p1, p2, pausedState, afterResume, stopped,
    };
  }, tabId);

  const cursors = spoke.samples.map((x) => x.c);
  const advanced = Math.max(...cursors) - Math.min(...cursors);
  const monotonic = cursors.every((c, i) => i === 0 || c >= cursors[i - 1]);
  const syncModes = [...new Set(spoke.samples.map((x) => x.sync))];
  console.log(`      voice: ${spoke.voice}`);
  console.log(`      cursor went ${cursors[0]} -> ${cursors[cursors.length - 1]}, sync: ${syncModes.join('/')}`);
  console.log(`      words seen: ${[...new Set(spoke.samples.map((x) => x.w))].slice(0, 12).join(' ')}`);
  check('speech started', spoke.samples.some((x) => x.st === 'playing'),
    JSON.stringify(spoke.samples.slice(0, 4)));
  check('the cursor advanced through the text', advanced > 10, 'advanced=' + advanced);
  check('the cursor never went backwards', monotonic, JSON.stringify(cursors));
  check('word sync reported exact or estimated', syncModes.some((m) => m === 'exact' || m === 'estimated'),
    syncModes.join('/'));
  check('speed setting reached the engine', spoke.samples.every((x) => x.rate === 2),
    JSON.stringify([...new Set(spoke.samples.map((x) => x.rate))]));
  check('pause holds the position', spoke.pausedState === 'paused' && spoke.p2 === spoke.p1,
    JSON.stringify({ p1: spoke.p1, p2: spoke.p2, st: spoke.pausedState }));
  check('resume carries on', spoke.afterResume > spoke.p2,
    JSON.stringify({ afterResume: spoke.afterResume, p2: spoke.p2 }));
  check('stop returns to idle', spoke.stopped === 'idle', spoke.stopped);

  // ---- PDF viewer ------------------------------------------------------
  console.log('\nPDF viewer');
  const pdfUrl = `chrome-extension://${extId}/test/fixtures/report.pdf`;
  const viewer = await browser.newPage();
  viewer.on('pageerror', (e) => console.error('   [viewer error]', e.message));
  viewer.on('console', (m) => { if (m.type() === 'error') console.error('   [viewer console]', m.text()); });
  await viewer.goto(
    `chrome-extension://${extId}/src/pdf/viewer.html?sstest=1&file=${encodeURIComponent(pdfUrl)}`,
    { waitUntil: 'domcontentloaded' }
  );
  await viewer.waitForFunction(
    () => globalThis.__screensayViewer && globalThis.__screensayViewer.reader && globalThis.__screensayViewer.reader.ready,
    { timeout: 25000 }
  ).catch(() => {});
  await viewer.waitForFunction(
    () => globalThis.__screensayViewer.pages[0] && !!globalThis.__screensayViewer.pages[0].canvas,
    { timeout: 20000 }
  ).catch(() => {});

  const pdfState = await viewer.evaluate(() => {
    const st = globalThis.__screensayViewer;
    if (!st) return { ok: false };
    const r = st.reader;
    // Replay every word on page 1 and compare the highlighted glyphs with
    // the text we claim to be speaking.
    const mismatches = [];
    const spanned = [];
    let mapped = 0, unmapped = 0;
    r.cursor = -1;
    for (let gi = 0; gi < r.tokens.length; gi++) {
      const tok = r.tokens[gi];
      const bl = r.blocks[tok.bi];
      if (!bl.pieces.length || bl.pieces[0].page !== 1) continue;
      r._setCursor(gi);
      const want = bl.text.slice(tok.s, tok.e);
      const got = r.hl.wordRange ? r.hl.wordRange.toString() : null;
      const bare = (x) => String(x).replace(/[\s\u2010-]/g, '');
      if (got == null) unmapped++;
      else if (got !== want && bare(got) !== bare(want)) mismatches.push({ gi, want, got });
      else {
        mapped++;
        if (got !== want) spanned.push({ want, got });
      }
    }
    return {
      ok: true,
      pages: st.pages.length,
      pageCount: document.getElementById('pageCount').textContent,
      total: r.total,
      blocks: r.blocks.length,
      canvasOnPage1: !!(st.pages[0] && st.pages[0].canvas),
      textLayerSpans: st.pages[0] && st.pages[0].spans ? st.pages[0].spans.size : 0,
      mapped, unmapped, mismatches: mismatches.slice(0, 6), mismatchCount: mismatches.length,
      spanned,
      rectOk: !!r.hl.wordRect(),
    };
  });
  check('viewer started', pdfState.ok, JSON.stringify(pdfState));
  check('loaded all pages', pdfState.pages === 3, JSON.stringify(pdfState.pageCount));
  check('rendered page 1 to canvas', pdfState.canvasOnPage1);
  check('built the text layer', pdfState.textLayerSpans > 5, 'spans=' + pdfState.textLayerSpans);
  check('every page-1 word maps to its glyphs', pdfState.mismatchCount === 0 && pdfState.unmapped === 0,
    JSON.stringify({ mapped: pdfState.mapped, unmapped: pdfState.unmapped, mismatches: pdfState.mismatches }));
  check('highlight has a real rectangle over the page', pdfState.rectOk);
  const zoom = await viewer.evaluate(async () => {
    const $ = (id) => document.getElementById(id);
    const vw = $('viewer');
    const page2 = globalThis.__screensayViewer.pages[1].el;
    vw.scrollTo({ top: page2.offsetTop - 12, behavior: 'auto' });
    await new Promise((r) => setTimeout(r, 500));
    const before = { page: $('pageNum').value, zoom: $('zoomLabel').textContent };
    $('zoomIn').click();
    await new Promise((r) => setTimeout(r, 900));
    const after = { page: $('pageNum').value, zoom: $('zoomLabel').textContent };
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 900));
    const afterResize = { page: $('pageNum').value, zoom: $('zoomLabel').textContent };
    return { before, after, afterResize };
  });
  check('zooming keeps the page you were on',
    zoom.before.page === '2' && zoom.after.page === '2', JSON.stringify(zoom));
  check('zooming actually changes the scale', zoom.before.zoom !== zoom.after.zoom, JSON.stringify(zoom));
  check('a window resize does not undo a zoom you chose',
    zoom.afterResize.zoom === zoom.after.zoom, JSON.stringify(zoom));

  check('a word hyphenated across lines highlights both halves',
    (pdfState.spanned || []).some((x) => x.want === 'interrupt' && /inter.?rupt/.test(x.got)),
    JSON.stringify(pdfState.spanned));
  // ---- taking over from another tab must not silence the new one -------
  console.log('\nSwitching tabs while reading');
  const page2 = await browser.newPage();
  await page2.goto(origin + '/words.html', { waitUntil: 'domcontentloaded' });
  const tab2 = await sw.evaluate(async (url) => {
    const [t] = await chrome.tabs.query({ url });
    return t ? t.id : null;
  }, origin + '/words.html');
  await sw.evaluate(async (id, files) => chrome.scripting.executeScript({ target: { tabId: id }, files }),
    tab2, CONTENT_FILES);
  await new Promise((r) => setTimeout(r, 1200));

  const handover = await sw.evaluate(async (a, b) => {
    const ask = (id, cmd) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd,
    }).catch(() => null);
    await Say.settings.set({ rate: 1.5, voiceURI: '', chunkChars: 240 });
    await new Promise((r) => setTimeout(r, 300));

    const rounds = [];
    for (let i = 0; i < 4; i++) {
      const from = i % 2 ? b : a;
      const to = i % 2 ? a : b;
      await ask(from, 'restart');
      await new Promise((r) => setTimeout(r, 800));
      await ask(to, 'restart');          // the user clicks a word in the other tab
      await new Promise((r) => setTimeout(r, 1800));
      const st = await ask(to, 'state');
      const eng = await toEngine({ type: Say.MSG.GET_STATE }).catch(() => null);
      const other = await ask(from, 'state');
      rounds.push({
        state: st && st.state.state,
        sync: st && st.state.sync,
        speaking: !!(eng && eng.speaking),
        engGen: eng && eng.gen,
        otherState: other && other.state.state,
      });
    }
    await ask(a, 'stop'); await ask(b, 'stop');
    return rounds;
  }, tabId, tab2);

  const silent = handover.filter((r) => r.state === 'playing' && !r.speaking);
  console.log('      ' + handover.map((r) => `${r.state}/${r.sync}/${r.speaking ? 'audio' : 'SILENT'}`).join('  '));
  check('the tab taken over is really speaking, not just highlighting', silent.length === 0,
    JSON.stringify(handover));
  check('handover keeps exact word sync', handover.every((r) => r.sync !== 'estimated'),
    JSON.stringify(handover.map((r) => r.sync)));
  check('the previous tab stops', handover.every((r) => r.otherState !== 'playing'),
    JSON.stringify(handover.map((r) => r.otherState)));

  // ---- a paused tab must not disable the next one -----------------------
  // Chrome's SpeechSynthesis pause is global and can wedge the engine for
  // good, so pausing in one tab used to kill playback in every other tab.
  console.log('\nPausing in one tab, then reading in another');
  const afterPause = await sw.evaluate(async (a, b) => {
    const ask = (id, cmd) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd,
    }).catch(() => null);
    const rounds = [];
    for (let i = 0; i < 2; i++) {
      await ask(a, 'stop'); await ask(b, 'stop');
      await new Promise((r) => setTimeout(r, 300));
      await ask(a, 'restart');
      await new Promise((r) => setTimeout(r, 1200));
      await ask(b, 'restart');          // b takes over, a is stopped
      await new Promise((r) => setTimeout(r, 1200));
      await ask(b, 'pause');            // and then b is paused
      await new Promise((r) => setTimeout(r, 700));
      const pausedEng = await toEngine({ type: Say.MSG.GET_STATE }).catch(() => null);

      await ask(a, 'toggle');           // back to a, press play
      await new Promise((r) => setTimeout(r, 2000));
      const first = await ask(a, 'state');
      await new Promise((r) => setTimeout(r, 2000));
      const second = await ask(a, 'state');
      const eng = await toEngine({ type: Say.MSG.GET_STATE }).catch(() => null);
      rounds.push({
        enginePausedWhilePaused: !!(pausedEng && pausedEng.paused),
        state: second && second.state.state,
        speaking: !!(eng && eng.speaking),
        moved: (second && second.state.cursor) - (first && first.state.cursor),
        error: second && second.state.error,
      });
    }
    await ask(a, 'stop'); await ask(b, 'stop');
    return rounds;
  }, tabId, tab2);

  console.log('      ' + afterPause.map((r) => `${r.state}/${r.speaking ? 'audio' : 'SILENT'}/+${r.moved}`).join('  '));
  check('pause never leaves the shared engine paused',
    afterPause.every((r) => !r.enginePausedWhilePaused), JSON.stringify(afterPause));
  check('the other tab speaks after a pause elsewhere',
    afterPause.every((r) => r.speaking && r.state === 'playing'), JSON.stringify(afterPause));
  check('and its highlight advances', afterPause.every((r) => r.moved > 0),
    JSON.stringify(afterPause));
  check('no error is reported', afterPause.every((r) => !r.error), JSON.stringify(afterPause));

  // ---- pause and resume inside one tab stay on the same word ------------
  const pauseResume = await sw.evaluate(async (id) => {
    const ask = (cmd) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd,
    }).catch(() => null);
    await ask('restart');
    await new Promise((r) => setTimeout(r, 1500));
    await ask('pause');
    await new Promise((r) => setTimeout(r, 300));
    const at = (await ask('state')).state;
    await new Promise((r) => setTimeout(r, 800));
    const held = (await ask('state')).state;
    await ask('play');
    await new Promise((r) => setTimeout(r, 2000));
    const back = (await ask('state')).state;
    const eng = await toEngine({ type: Say.MSG.GET_STATE }).catch(() => null);
    await ask('stop');
    return {
      paused: at.state, heldCursor: held.cursor === at.cursor, from: at.cursor,
      resumedState: back.state, moved: back.cursor - at.cursor,
      speaking: !!(eng && eng.speaking),
    };
  }, tabId);
  check('pause holds its place', pauseResume.paused === 'paused' && pauseResume.heldCursor,
    JSON.stringify(pauseResume));
  check('resume speaks again from that word',
    pauseResume.resumedState === 'playing' && pauseResume.speaking && pauseResume.moved > 0,
    JSON.stringify(pauseResume));

  // ---- clicking word after word must not wedge the engine ---------------
  console.log('\nRapid click-to-start');
  const rapid = await sw.evaluate(async (id) => {
    const ask = (cmd, args) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd, args,
    }).catch(() => null);
    await ask('restart');
    await new Promise((r) => setTimeout(r, 600));
    // Eight clicks in quick succession, each a cancel-and-respeak.
    for (let i = 0; i < 8; i++) {
      await ask('seekFraction', { f: 0.1 + i * 0.05 });
      await new Promise((r) => setTimeout(r, 140));
    }
    await new Promise((r) => setTimeout(r, 2200));
    const st = await ask('state');
    const eng = await toEngine({ type: Say.MSG.GET_STATE }).catch(() => null);
    const first = st && st.state.cursor;
    await new Promise((r) => setTimeout(r, 1500));
    const st2 = await ask('state');
    await ask('stop');
    return {
      state: st && st.state.state, sync: st && st.state.sync,
      speaking: !!(eng && eng.speaking), error: st && st.state.error,
      advanced: (st2 && st2.state.cursor) - first,
    };
  }, tabId);
  check('still speaking after eight quick clicks', rapid.state === 'playing' && rapid.speaking,
    JSON.stringify(rapid));
  check('no error raised by the restarts', !rapid.error, String(rapid.error));
  check('and it carries on reading', rapid.advanced > 0, JSON.stringify(rapid));
  await page2.close();

  // ---- changing settings mid-sentence must not desync the engine --------
  console.log('\nSettings changed during playback');
  const live = await sw.evaluate(async (id) => {
    const ask = (cmd, args) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd, args,
    });
    await Say.settings.set({ chunkChars: 90, rate: 2, voiceURI: '' });
    await new Promise((r) => setTimeout(r, 400));
    await ask('stop');
    await ask('restart');
    const trail = [];
    const sample = async () => {
      const r = await ask('state').catch(() => null);
      if (r && r.state) trail.push({ c: r.state.cursor, st: r.state.state, n: r.state.total });
    };
    for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 400)); await sample(); }
    // The thing the user did: nudge utterance length while it is speaking.
    for (const cc of [600, 160, 420]) {
      await Say.settings.set({ chunkChars: cc });
      await new Promise((r) => setTimeout(r, 600));
      await sample();
    }
    for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 400)); await sample(); }
    await ask('stop');
    const all = await chrome.storage.local.get(null);
    const key = Object.keys(all).find((k) => k.startsWith('pg:') && /article/.test(k));
    return { trail, saved: key ? all[key] : null };
  }, tabId);

  const cs2 = live.trail.map((x) => x.c);
  const biggestJump = cs2.reduce((m, c, i) => (i ? Math.max(m, c - cs2[i - 1]) : m), 0);
  const wentBack = cs2.some((c, i) => i > 0 && c < cs2[i - 1]);
  const ended = live.trail.some((x) => x.st === 'ended');
  const totals = [...new Set(live.trail.map((x) => x.n))];
  console.log(`      cursor trail: ${cs2.join(' ')}`);
  check('reading continues across the change', !ended, JSON.stringify(live.trail.slice(-4)));
  check('the cursor never jumps a chunk of text', biggestJump <= 20, 'biggest jump = ' + biggestJump);
  check('the cursor never runs backwards', !wentBack, cs2.join(' '));
  check('the word count is unaffected by utterance length', totals.length === 1, JSON.stringify(totals));
  check('the saved position is not parked at the end',
    live.saved && live.saved.gi < live.saved.total - 3,
    JSON.stringify(live.saved && { gi: live.saved.gi, total: live.saved.total }));

  // ---- optional AI cleanup must fail safe, never throw ------------------
  console.log('\nOptional AI cleanup');
  const ai = await sw.evaluate(async () => {
    const payload = { fp: 'test', blocks: [{ i: 0, kind: 'p', text: 'Hello there.' }] };
    const off = await Say.aiClean(payload);
    await Say.settings.set({ ai: { enabled: true, provider: 'gemini', apiKey: '' } });
    const noKey = await Say.aiClean(payload);
    await Say.settings.set({ ai: { enabled: false, apiKey: '' } });
    return { off, noKey };
  });
  check('skips cleanly when switched off', ai.off.skipped === 'disabled' && ai.off.ops.length === 0,
    JSON.stringify(ai.off));
  check('skips cleanly with no API key', ai.noKey.skipped === 'no-api-key', JSON.stringify(ai.noKey));

  // ---- popup extras: 4x, scroll toggle, forgetting a page --------------
  console.log('\nPopup controls');
  await sw.evaluate(async () => {
    await Say.settings.set({ autoScroll: true, rate: 1 });
    await chrome.storage.local.set({
      'pg:http://example.com/one': { gi: 40, total: 200, pct: 0.2, at: Date.now(), title: 'Keep me', url: 'http://example.com/one' },
      'pg:http://example.com/two': { gi: 90, total: 200, pct: 0.45, at: Date.now() - 1000, title: 'Forget me', url: 'http://example.com/two' },
    });
  });

  const pop = await browser.newPage();
  const popErrors = [];
  pop.on('pageerror', (e) => popErrors.push(e.message));
  pop.on('console', (m) => { if (m.type() === 'error') popErrors.push(m.text()); });
  await pop.goto(`chrome-extension://${extId}/src/popup/popup.html`, { waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 1500));

  const slider = await pop.evaluate(() => {
    const el = document.getElementById('rate');
    return { max: el.max, min: el.min, ticks: [...document.querySelectorAll('.ticks span')].map((s) => s.textContent) };
  });
  check('the speed slider reaches 4x', slider.max === '4' && slider.min === '0.5', JSON.stringify(slider));
  check('the slider is labelled up to 4x', slider.ticks.includes('4'), JSON.stringify(slider.ticks));

  const rateCap = await sw.evaluate(() => ({
    max: Say.MAX_RATE, four: Say.clampRate(4), over: Say.clampRate(7), fmt: Say.fmtRate(4),
  }));
  check('4x survives clamping', rateCap.max === 4 && rateCap.four === 4 && rateCap.over === 4,
    JSON.stringify(rateCap));
  check('4x formats cleanly', rateCap.fmt === '4\u00d7', rateCap.fmt);

  const scroll = await pop.evaluate(async () => {
    const box = document.getElementById('autoScroll');
    if (!box) return { present: false };
    const before = box.checked;
    box.click();
    await new Promise((r) => setTimeout(r, 400));
    const stored = (await chrome.storage.local.get('settings')).settings;
    return { present: true, before, after: box.checked, stored: stored.autoScroll };
  });
  check('the popup has the follow-along scroll toggle', scroll.present);
  const extras = await pop.evaluate(() => ({
    tables: !!document.getElementById('readTables'),
    reset: !!document.getElementById('reset'),
    resetLabel: (document.getElementById('reset') || {}).textContent,
  }));
  check('the popup has the table toggle', extras.tables);
  check('the popup has a reset button', extras.reset && /reset/i.test(extras.resetLabel || ''),
    JSON.stringify(extras));
  check('the toggle starts from the saved value', scroll.before === true, JSON.stringify(scroll));
  check('turning it off is written to settings', scroll.after === false && scroll.stored === false,
    JSON.stringify(scroll));

  const recent = await pop.evaluate(async () => {
    const rows = () => [...document.querySelectorAll('#recentList li')].map((li) => ({
      title: li.querySelector('.t').textContent,
      hasDelete: !!li.querySelector('.del'),
    }));
    const before = rows();
    const target = [...document.querySelectorAll('#recentList li')]
      .find((li) => li.querySelector('.t').textContent === 'Forget me');
    if (!target) return { before, found: false };
    target.querySelector('.del').click();
    await new Promise((r) => setTimeout(r, 400));
    const keys = Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('pg:http://example.com'));
    return { before, found: true, after: rows(), keys };
  });
  check('each remembered page has a delete button',
    recent.before.length >= 2 && recent.before.every((r) => r.hasDelete), JSON.stringify(recent.before));
  check('deleting removes the row', recent.found && !recent.after.some((r) => r.title === 'Forget me'),
    JSON.stringify(recent.after));
  check('deleting removes the stored position',
    recent.keys && recent.keys.length === 1 && recent.keys[0].endsWith('/one'), JSON.stringify(recent.keys));
  check('deleting leaves the other pages alone',
    recent.after.some((r) => r.title === 'Keep me'), JSON.stringify(recent.after));
  check('no popup errors while doing all that', popErrors.length === 0, popErrors.join(' | '));
  await pop.close();
  await sw.evaluate(async () => Say.settings.set({ autoScroll: true }));

  // ---- settings must reach the engine on a handover --------------------
  // A standalone config message is dropped while another tab still owns the
  // engine, so the settings travel with the speak request.
  console.log('\nSettings on handover');
  const cfg = await sw.evaluate(async (a, b) => {
    const ask = (id, cmd) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd,
    }).catch(() => null);
    const list = await toEngine({ type: Say.MSG.GET_VOICES });
    const voices = Say.curateVoices((list && list.voices) || [], true)
      .filter((v) => v.localService);
    await ask(a, 'stop'); await ask(b, 'stop');

    await Say.settings.set({ rate: 1, voiceURI: voices[0] ? voices[0].voiceURI : '' });
    await new Promise((r) => setTimeout(r, 400));
    await ask(a, 'restart');
    await new Promise((r) => setTimeout(r, 1200));
    const first = await toEngine({ type: Say.MSG.GET_STATE });

    // Change the settings, then start the *other* tab.
    await Say.settings.set({ rate: 2.5, voiceURI: voices[1] ? voices[1].voiceURI : '' });
    await new Promise((r) => setTimeout(r, 400));
    await ask(b, 'restart');
    await new Promise((r) => setTimeout(r, 1400));
    const second = await toEngine({ type: Say.MSG.GET_STATE });
    await ask(a, 'stop'); await ask(b, 'stop');
    return {
      distinctVoices: voices.length >= 2,
      firstRate: first && first.cfg && first.cfg.rate,
      secondRate: second && second.cfg && second.cfg.rate,
      firstVoice: first && first.cfg && first.cfg.voiceURI,
      secondVoice: second && second.cfg && second.cfg.voiceURI,
      wantFirst: voices[0] && voices[0].voiceURI,
      wantSecond: voices[1] && voices[1].voiceURI,
    };
  }, tabId, tab2);
  check('the first tab speaks with the chosen rate', cfg.firstRate === 1, JSON.stringify(cfg));
  check('a tab taking over applies the current rate', cfg.secondRate === 2.5, JSON.stringify(cfg));
  check('and the current voice', !cfg.distinctVoices || cfg.secondVoice === cfg.wantSecond,
    JSON.stringify(cfg));

  // ---- the reset button has to actually recover a stuck engine ---------
  console.log('\nReset the reader');
  const reset = await sw.evaluate(async (id) => {
    const ask = (cmd) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd,
    }).catch(() => null);
    await ask('restart');
    await new Promise((r) => setTimeout(r, 1200));
    const playing = await ask('state');

    const before = (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length;
    const res = await hardReset(id);
    const after = (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length;
    const idle = await ask('state');

    // The whole point: it can speak again afterwards.
    await ask('restart');
    await new Promise((r) => setTimeout(r, 1800));
    const again = await ask('state');
    const eng = await toEngine({ type: Say.MSG.GET_STATE }).catch(() => null);
    await ask('stop');
    return {
      wasPlaying: playing && playing.state.state,
      res, before, after,
      afterState: idle && idle.state.state,
      afterError: idle && idle.state.error,
      replay: again && again.state.state,
      replaySpeaking: !!(eng && eng.speaking),
      replayCursor: again && again.state.cursor,
    };
  }, tabId);
  check('reset reports success', reset.res && reset.res.ok === true, JSON.stringify(reset.res));
  check('the speech engine is rebuilt, not merely stopped',
    reset.before === 1 && reset.after === 1, JSON.stringify({ before: reset.before, after: reset.after }));
  check('the reader goes idle and clears any error',
    reset.afterState === 'idle' && !reset.afterError, JSON.stringify(reset));
  check('it can speak again afterwards',
    reset.replay === 'playing' && reset.replaySpeaking && reset.replayCursor > 0, JSON.stringify(reset));

  // The real test: wedge SpeechSynthesis, then recover from it.
  const wedged = await sw.evaluate(async (id) => {
    const ask = (cmd) => chrome.tabs.sendMessage(id, {
      target: Say.TARGET.READER, type: Say.MSG.READER_CMD, cmd,
    }).catch(() => null);
    await ask('restart');
    await new Promise((r) => setTimeout(r, 900));
    // Pause the engine behind the reader's back: audio stops, the reader
    // still believes it is playing. This is what "stuck" looks like.
    await toEngine({ type: Say.MSG.ENGINE_PAUSE });
    await new Promise((r) => setTimeout(r, 900));
    const stuckEng = await toEngine({ type: Say.MSG.GET_STATE });
    await hardReset(id);
    await ask('restart');
    await new Promise((r) => setTimeout(r, 1800));
    const eng = await toEngine({ type: Say.MSG.GET_STATE });
    const st = await ask('state');
    await ask('stop');
    return { stuckPaused: !!(stuckEng && stuckEng.paused), speaking: !!(eng && eng.speaking), paused: !!(eng && eng.paused), state: st && st.state.state };
  }, tabId);
  check('a wedged engine really was wedged', wedged.stuckPaused, JSON.stringify(wedged));
  check('reset unwedges it and audio returns',
    wedged.speaking && !wedged.paused && wedged.state === 'playing', JSON.stringify(wedged));

  // ---- the table toggle must re-read the page, not just save a flag ----
  console.log('\nTable toggle from the popup');
  const tables = await sw.evaluate(async (id) => {
    const probe = async () => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: id }, world: 'ISOLATED',
        func: () => {
          const r = globalThis.__screensayApp.reader;
          return { total: r.total, text: r.blocks.map((b) => b.text).join(' ') };
        },
      });
      return r.result;
    };
    await Say.settings.set({ readTables: true });
    await new Promise((r) => setTimeout(r, 1400));
    const on = await probe();
    await Say.settings.set({ readTables: false });
    await new Promise((r) => setTimeout(r, 1400));
    const off = await probe();
    await Say.settings.set({ readTables: true });
    await new Promise((r) => setTimeout(r, 1400));
    const back = await probe();
    return {
      onRows: /Row 1\. Cable: Marea/.test(on.text), onTotal: on.total,
      offRows: /Row 1\. Cable: Marea/.test(off.text), offTotal: off.total,
      offHasCells: /Marea/.test(off.text),
      backRows: /Row 1\. Cable: Marea/.test(back.text), backTotal: back.total,
    };
  }, tabId);
  check('tables read as sentences when the toggle is on', tables.onRows, JSON.stringify(tables));
  check('turning it off re-reads the page immediately', !tables.offRows && tables.offTotal !== tables.onTotal,
    JSON.stringify(tables));
  check('the cell text is still read, just not as labelled rows', tables.offHasCells, JSON.stringify(tables));
  check('turning it back on restores them', tables.backRows && tables.backTotal === tables.onTotal,
    JSON.stringify(tables));

  // ---- popup and options must render without throwing ------------------
  console.log('\nExtension pages');
  for (const [label, rel] of [['popup', 'src/popup/popup.html'], ['options', 'src/options/options.html']]) {
    const p = await browser.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await p.goto(`chrome-extension://${extId}/${rel}`, { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1500));
    const info = await p.evaluate(() => ({
      voiceOptions: document.querySelectorAll('#voice option, #voiceURI option').length,
      rate: document.querySelector('#rate') ? document.querySelector('#rate').value : null,
      text: document.body.innerText.slice(0, 200),
    }));
    check(`${label} renders without errors`, errors.length === 0, errors.join(' | '));
    check(`${label} lists voices`, info.voiceOptions > 1, 'options=' + info.voiceOptions);
    check(`${label} shows the speed control`, info.rate != null, JSON.stringify(info.rate));
    await p.close();
  }
} finally {
  await browser.close();
  server.close();
  fs.rmSync(extDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
