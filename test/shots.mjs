import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChromeForTesting } from './chrome.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(HERE, 'shots');
fs.mkdirSync(OUT, { recursive: true });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screensay-'));
fs.cpSync(ROOT, dir, { recursive: true, filter: (s) => !/node_modules|\.git($|\/)|\.browsers|shots/.test(s) });
const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
mf.host_permissions = ['<all_urls>'];
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'article.html';
  const f = path.resolve(path.join(HERE, 'fixtures'), rel);
  if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'screensay-profile-'));
const browser = await puppeteer.launch({
  executablePath: findChromeForTesting(), headless: true, userDataDir: profile,
  args: ['--no-sandbox', '--mute-audio', `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  defaultViewport: { width: 1100, height: 780 },
});
let swT = null;
for (let i = 0; i < 60 && !swT; i++) {
  swT = browser.targets().find((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'));
  if (!swT) await new Promise((r) => setTimeout(r, 200));
}
const extId = new URL(swT.url()).host;
const sw = await swT.worker();

// ---- web page with a live highlight ------------------------------------
const page = await browser.newPage();
await page.goto(origin + '/article.html', { waitUntil: 'domcontentloaded' });
const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, origin + '/article.html');
await sw.evaluate(async (id) => chrome.scripting.executeScript({
  target: { tabId: id },
  files: ['src/common/const.js', 'src/core/tokenize.js', 'src/core/extract.js',
    'src/core/highlight.js', 'src/core/reader.js', 'src/content/content.js'],
}), tabId);
await new Promise((r) => setTimeout(r, 1400));
await sw.evaluate(async (id) => {
  await chrome.scripting.executeScript({
    target: { tabId: id }, world: 'ISOLATED',
    func: () => {
      const r = globalThis.__screensayApp.reader;
      let gi = 0;
      for (let i = 0; i < r.tokens.length; i++) {
        const t = r.tokens[i];
        if (r.blocks[t.bi].text.slice(t.s, t.e) === 'terabits') { gi = i; break; }
      }
      r.state = 'playing';
      r.cursor = -1;
      r._setCursor(gi);
      globalThis.__screensayApp.renderHud(r.snapshot());
    },
  });
}, tabId);
await new Promise((r) => setTimeout(r, 500));
await page.screenshot({ path: path.join(OUT, 'page-highlight.png') });

// ---- PDF viewer with a live highlight ----------------------------------
const v = await browser.newPage();
await v.goto(`chrome-extension://${extId}/src/pdf/viewer.html?sstest=1&file=${encodeURIComponent(`chrome-extension://${extId}/test/fixtures/report.pdf`)}`, { waitUntil: 'domcontentloaded' });
await v.waitForFunction(() => globalThis.__screensayViewer?.pages?.[0]?.canvas, { timeout: 25000 }).catch(() => {});
await new Promise((r) => setTimeout(r, 1200));
await v.evaluate(() => {
  const r = globalThis.__screensayViewer.reader;
  let gi = 0;
  for (let i = 0; i < r.tokens.length; i++) {
    const t = r.tokens[i];
    if (r.blocks[t.bi].text.slice(t.s, t.e) === 'interrupt') { gi = i; break; }
  }
  r.state = 'playing';
  r.cursor = -1;
  r._setCursor(gi);
});
await new Promise((r) => setTimeout(r, 600));
await v.screenshot({ path: path.join(OUT, 'pdf-highlight.png') });

// ---- popup -------------------------------------------------------------
const p = await browser.newPage();
await p.setViewport({ width: 340, height: 700 });
await sw.evaluate(async () => {
  await Say.settings.set({ rate: 2.5, autoScroll: true });
  await chrome.storage.local.set({
    'pg:https://example.com/a': { gi: 40, total: 200, pct: 0.31, at: Date.now(), title: 'The cables beneath the sea', url: 'https://example.com/a' },
    'pg:https://example.com/b': { gi: 90, total: 400, pct: 0.62, at: Date.now() - 9e5, title: 'Annual report 2026.pdf', url: 'https://example.com/b' },
  });
});
await p.goto(`chrome-extension://${extId}/src/popup/popup.html`, { waitUntil: 'domcontentloaded' });
await new Promise((r) => setTimeout(r, 1600));
await p.screenshot({ path: path.join(OUT, 'popup.png') });

await browser.close();
server.close();
fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(profile, { recursive: true, force: true });
console.log('shots in', OUT);
