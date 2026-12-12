/* Loads the real core modules into a real Chrome page and checks the parts
 * that matter: what gets read, and whether every spoken word maps back to
 * exactly the right characters in the DOM. */
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from './chrome.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');


const CORE = [
  'src/common/const.js',
  'src/core/tokenize.js',
  'src/core/extract.js',
  'src/core/highlight.js',
  'src/core/reader.js',
  'src/pdf/pdftext.js',
];

export async function withPage(fn, fixture) {
  const server = http.createServer((req, res) => {
    const file = path.join(HERE, 'fixtures', decodeURIComponent(req.url.split('?')[0]));
    if (!file.startsWith(path.join(HERE, 'fixtures')) || !fs.existsSync(file)) {
      res.writeHead(404); res.end('no'); return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio'],
  });
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('   [page error]', e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') console.error('   [console]', m.text());
    });
    await page.goto(`http://127.0.0.1:${port}/${fixture || 'article.html'}`, { waitUntil: 'domcontentloaded' });
    await installStubs(page);
    for (const f of CORE) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, f), 'utf8') });
    }
    return await fn(page, { port, browser });
  } finally {
    await browser.close();
    server.close();
  }
}

/** Minimal chrome.* surface so the core modules load unchanged. */
async function installStubs(page) {
  await page.evaluate(() => {
    const store = {};
    const listeners = [];
    globalThis.__sent = [];
    globalThis.chrome = {
      storage: {
        local: {
          async get(keys) {
            if (keys == null) return { ...store };
            if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
            if (Array.isArray(keys)) {
              const o = {};
              for (const k of keys) if (k in store) o[k] = store[k];
              return o;
            }
            return { ...keys, ...store };
          },
          async set(obj) {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
              changes[k] = { oldValue: store[k], newValue: v };
              store[k] = v;
            }
            listeners.forEach((fn) => fn(changes, 'local'));
          },
          async remove(keys) {
            for (const k of [].concat(keys)) delete store[k];
          },
        },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
      runtime: {
        connect() {
          const port = {
            postMessage(m) { globalThis.__sent.push(m); },
            disconnect() {},
            onMessage: { addListener() {} },
            onDisconnect: { addListener() {} },
          };
          globalThis.__port = port;
          return port;
        },
        sendMessage: async () => ({}),
        onMessage: { addListener() {}, removeListener() {} },
        getURL: (p) => 'chrome-extension://test/' + p,
      },
    };
  });
}
