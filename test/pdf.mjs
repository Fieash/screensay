/* Runs the real PDF text pipeline (src/pdf/pdftext.js) over a real PDF,
 * in the page context so pdf.js has a DOM to work with. */
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from './chrome.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');


const TYPES = { '.pdf': 'application/pdf', '.mjs': 'text/javascript', '.js': 'text/javascript', '.html': 'text/html' };

export async function runPdfPipeline(pdfName) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    const roots = [path.join(HERE, 'fixtures'), ROOT];
    for (const base of roots) {
      const file = path.resolve(base, rel);
      if (file.startsWith(base) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
        res.end(fs.readFileSync(file));
        return;
      }
    }
    res.writeHead(404); res.end('no');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio'],
  });
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('   [page error]', e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.error('   [console]', m.text()); });
    await page.goto(base + '/blank.html', { waitUntil: 'domcontentloaded' });
    for (const f of ['src/common/const.js', 'src/core/tokenize.js', 'src/core/extract.js', 'src/pdf/pdftext.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, f), 'utf8') });
    }
    return await page.evaluate(async (base2, name) => {
      const pdfjs = await import(base2 + '/vendor/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = base2 + '/vendor/pdf.worker.min.mjs';
      const pdf = await pdfjs.getDocument({
        url: base2 + '/' + name,
        standardFontDataUrl: base2 + '/vendor/standard_fonts/',
      }).promise;

      const PT = globalThis.Say.pdftext;
      const pages = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        const pg = await pdf.getPage(n);
        const vp1 = pg.getViewport({ scale: 1 });
        const tc = await pg.getTextContent();
        const entries = PT.entriesFor(tc, vp1);
        pages.push({ num: n, vp1, entries, styles: tc.styles, lines: PT.linesFor(entries) });
      }
      const dropped = PT.markFurniture(pages);
      const blocks = PT.buildBlocks(pages, {});
      return {
        numPages: pdf.numPages,
        dropped,
        lines: pages.map((p) => p.lines.map((l) => ({ text: l.text, drop: !!l.drop, band: l.band || null }))),
        blocks: blocks.map((b) => ({
          text: b.text, kind: b.kind,
          pages: [...new Set(b.pieces.map((x) => x.page))],
          pieceCount: b.pieces.length,
        })),
      };
    }, base, pdfName);
  } finally {
    await browser.close();
    server.close();
  }
}
