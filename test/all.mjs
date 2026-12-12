/* Runs every suite in sequence. */
import { spawn } from 'node:child_process';

const suites = [
  ['core (DOM extraction, mapping, resume)', 'run.mjs'],
  ['pdf (text pipeline on a real document)', 'run-pdf.mjs'],
  ['e2e (extension loaded in Chrome)', 'e2e.mjs'],
];

let failed = 0;
for (const [name, file] of suites) {
  console.log('\n── ' + name + ' ' + '─'.repeat(Math.max(0, 50 - name.length)));
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [file], { stdio: 'inherit' });
    p.on('close', resolve);
  });
  if (code !== 0) failed++;
}
console.log(failed ? `\n${failed} suite(s) failed` : '\nAll suites passed');
process.exit(failed ? 1 : 0);
