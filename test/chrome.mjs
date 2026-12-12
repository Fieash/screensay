/* Locates a Chrome binary that permits --load-extension (Chrome for Testing),
 * falling back to the installed Google Chrome for the non-extension tests. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function findChromeForTesting() {
  const base = path.join(HERE, '.browsers', 'chrome');
  if (!fs.existsSync(base)) return null;
  for (const dir of fs.readdirSync(base)) {
    const bin = path.join(base, dir, 'chrome-mac-arm64',
      'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
    if (fs.existsSync(bin)) return bin;
    const x64 = bin.replace('mac-arm64', 'mac-x64');
    if (fs.existsSync(x64)) return x64;
  }
  return null;
}

export function findChrome() {
  return findChromeForTesting() || (fs.existsSync(STABLE) ? STABLE : null);
}
