import { runPdfPipeline } from './pdf.mjs';

let pass = 0, fail = 0; const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; failures.push(name); console.log('  ✗ ' + name + (detail ? '\n      ' + detail : '')); }
}

const r = await runPdfPipeline('report.pdf');
const texts = r.blocks.map((b) => b.text);
const joined = texts.join('\n');

console.log('\nPDF text pipeline');
check('opened all three pages', r.numPages === 3, 'numPages=' + r.numPages);
check('found text blocks', r.blocks.length >= 5, JSON.stringify(texts, null, 1));
check('dropped the running header', !/Annual Report/.test(joined), joined);
check('dropped the page numbers', !/\bPage [123]\b/.test(joined), joined);
check('reported what it dropped', r.dropped >= 6, 'dropped=' + r.dropped);
check('kept a unique line in the header band', /Appendix C: Methodology/.test(joined), joined);
check('rejoined a word hyphenated across lines', /can interrupt service/.test(joined), joined);
check('joined wrapped lines into one paragraph',
  /The repair fleet is small and ageing\. A single break can interrupt service for weeks at a time, and the ships are booked months ahead\./.test(joined),
  joined);
check('split on a wider vertical gap',
  texts.some((t) => /^A second paragraph begins/.test(t)), JSON.stringify(texts, null, 1));
check('detected the larger font as a heading',
  r.blocks.some((b) => b.kind === 'heading' && /Undersea Infrastructure/.test(b.text)),
  JSON.stringify(r.blocks.map((b) => [b.kind, b.text.slice(0, 40)])));
check('inserted a space across a positional gap', /Capacity grew quickly after 2019/.test(joined), joined);
check('every block maps back to glyph items', r.blocks.every((b) => b.pieceCount > 0));
check('kept page 2 and 3 prose',
  /cloud providers/.test(joined) && /public filings/.test(joined), joined);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
