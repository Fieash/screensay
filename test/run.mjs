/* screensay test suite. Runs the real core modules in real Chrome. */
import { withPage } from './browser.mjs';

let pass = 0, fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else {
    fail++; failures.push(name + (detail ? '\n      ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? '\n      ' + detail : ''));
  }
}

const results = await withPage(async (page) => {
  // ------------------------------------------------ extraction & mapping
  const r = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const settings = await Say.settings.get();
    const { blocks, root } = Say.extract.fromDocument(document, settings);
    const reader = new Say.Reader({ doc: document, pageUrl: location.href, settings });
    reader.setBlocks(blocks);

    // Walk every token the way a speech engine would, and compare the
    // highlighted DOM range against the text we claim to be speaking.
    const mismatches = [];
    reader.cursor = -1;   // force the first token to highlight too
    let mapped = 0, unmapped = 0;
    const unmappedKinds = {};
    for (let u = 0; u < reader.units.length; u++) {
      const unit = reader.units[u];
      reader.gen = 7;
      // Register the utterance the way _startAt/_feedNext would: the reader
      // deliberately ignores word events for anything it did not queue.
      reader.offsets.set(u, 0);
      for (let gi = unit.t0; gi < unit.t1; gi++) {
        const tok = reader.tokens[gi];
        const want = reader.blocks[tok.bi].text.slice(tok.s, tok.e);
        reader._onEngine({
          type: Say.MSG.EV_WORD, gen: 7, id: u,
          charIndex: tok.s - unit.s, charLength: tok.e - tok.s,
        });
        if (reader.cursor !== gi) {
          mismatches.push({ kind: 'cursor', gi, got: reader.cursor, want });
          continue;
        }
        const range = reader.hl.wordRange;
        const got = range ? range.toString() : null;
        if (got == null) {
          unmapped++;
          const k = reader.blocks[tok.bi].kind;
          unmappedKinds[k] = (unmappedKinds[k] || 0) + 1;
        } else if (got !== want) {
          mismatches.push({ kind: 'text', gi, want, got, block: reader.blocks[tok.bi].kind });
        } else {
          mapped++;
        }
      }
    }

    // Units must tile each block's text exactly, in order.
    const unitGaps = [];
    for (let i = 1; i < reader.units.length; i++) {
      const a = reader.units[i - 1], b = reader.units[i];
      if (a.bi === b.bi && a.e !== b.s) unitGaps.push([i, a.e, b.s]);
    }
    const tokenOrder = reader.tokens.every((t, i) =>
      i === 0 || reader.tokens[i - 1].u <= t.u);

    return {
      rootTag: root ? root.tagName : null,
      texts: blocks.map((b) => b.text),
      kinds: blocks.map((b) => b.kind),
      tokens: reader.tokens.length,
      units: reader.units.length,
      maxUnit: Math.max(...reader.units.map((u) => u.text.length)),
      mapped, unmapped, unmappedKinds,
      mismatches: mismatches.slice(0, 8),
      mismatchCount: mismatches.length,
      unitGaps,
      tokenOrder,
      highlightSupported: Say.HIGHLIGHT_SUPPORTED,
      rectOk: !!reader.hl.wordRect(),
    };
  });

  // --------------------------------------------------------- click to start
  const click = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const settings = await Say.settings.get();
    const { blocks } = Say.extract.fromDocument(document, settings);
    const reader = new Say.Reader({ doc: document, pageUrl: location.href, settings });
    reader.setBlocks(blocks);

    // Pick a word in the middle of the second paragraph and click its centre.
    const target = 'sabotage';
    let gi = -1;
    for (let i = 0; i < reader.tokens.length; i++) {
      const t = reader.tokens[i];
      if (reader.blocks[t.bi].text.slice(t.s, t.e) === target) { gi = i; break; }
    }
    if (gi < 0) return { found: false };
    reader.cursor = gi;
    reader._highlight();
    const rect = reader.hl.wordRect();
    reader.cursor = 0;
    reader.hl.clear();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const ok = reader.startFromDom(
      (Say.caretPositionAt(document, x, y) || {}).node,
      (Say.caretPositionAt(document, x, y) || {}).offset,
      false
    );
    const tok = reader.tokens[reader.cursor];
    return {
      found: true, ok,
      word: tok ? reader.blocks[tok.bi].text.slice(tok.s, tok.e) : null,
      want: target,
    };
  });

  // ------------------------------------------------------------- resume
  const resume = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const settings = await Say.settings.get();
    const { blocks } = Say.extract.fromDocument(document, settings);
    const reader = new Say.Reader({ doc: document, pageUrl: location.href, settings });
    reader.setBlocks(blocks);
    const gi = Math.floor(reader.tokens.length * 0.6);
    reader.cursor = gi;
    reader._saveNow();
    const exact = await reader.savedPosition();

    // Same content, extra paragraph in front: the fingerprint changes, so the
    // stored word sequence has to be found again.
    const p = document.createElement('p');
    p.textContent = 'An inserted opening paragraph that shifts every index.';
    document.querySelector('article').prepend(p);
    const again = Say.extract.fromDocument(document, settings);
    const r2 = new Say.Reader({ doc: document, pageUrl: location.href, settings });
    r2.setBlocks(again.blocks);
    const shifted = await r2.savedPosition();
    p.remove();

    const word = (rd, i) => {
      const t = rd.tokens[i];
      return t ? rd.blocks[t.bi].text.slice(t.s, t.e) : null;
    };
    return {
      exactGi: exact && exact.gi, exactFlag: exact && exact.exact, wantGi: gi,
      shiftedGi: shifted && shifted.gi, shiftedExact: shifted && shifted.exact,
      wordBefore: word(reader, gi),
      wordAfter: shifted ? word(r2, shifted.gi) : null,
    };
  });

  // ------------------------------------------------- finished-document resume
  const atEnd = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const settings = await Say.settings.get();
    const { blocks } = Say.extract.fromDocument(document, settings);
    const reader = new Say.Reader({ doc: document, pageUrl: 'http://x/end-test', settings });
    reader.setBlocks(blocks);

    reader.cursor = reader.tokens.length - 1;
    reader.state = 'ended';
    reader._saveNow();
    const afterFinishing = await reader.savedPosition();

    // A position a word or two from the end is just as useless.
    reader.state = 'playing';
    reader.cursor = reader.tokens.length - 2;
    reader._saveNow();
    const nearEnd = await reader.savedPosition();

    reader.cursor = Math.floor(reader.tokens.length / 2);
    reader._saveNow();
    const middle = await reader.savedPosition();
    return {
      afterFinishing, nearEnd,
      middleGi: middle && middle.gi, wantMiddle: reader.cursor,
    };
  });

  // ------------------------------------------------------- voice curation
  const voices = await page.evaluate(() => {
    const Say = globalThis.Say;
    const list = [
      { voiceURI: 'u1', name: 'Samantha', lang: 'en-US', localService: true },
      { voiceURI: 'u2', name: 'Daniel', lang: 'en-GB', localService: true },
      { voiceURI: 'u3', name: 'Google US English', lang: 'en-US', localService: false },
      { voiceURI: 'u4', name: 'Google UK English', lang: 'en_GB', localService: false },
      { voiceURI: 'u5', name: 'Anna', lang: 'de-DE', localService: true },
      { voiceURI: 'u6', name: 'Karen', lang: 'en-AU', localService: true },
    ];
    const curated = Say.curateVoices(list, false);
    const all = Say.curateVoices(list, true);
    const rec = Say.recommendedVoice(curated);

    const sel = document.createElement('select');
    document.body.appendChild(sel);
    Say.fillVoiceSelect(sel, list, { voiceURI: '', allVoices: false });
    const labels = [...sel.querySelectorAll('option')].map((o) => o.textContent);
    const groups = [...sel.querySelectorAll('optgroup')].map((g) => g.label);

    // A voice chosen before the list was narrowed must still be shown.
    Say.fillVoiceSelect(sel, list, { voiceURI: 'u5', allVoices: false });
    const kept = { value: sel.value, labels: [...sel.querySelectorAll('option')].map((o) => o.textContent) };

    // Network-only fallback: no on-device English installed.
    const networkOnly = Say.curateVoices(list.filter((v) => !v.localService), false);
    sel.remove();
    return {
      curated: curated.map((v) => v.name),
      all: all.length,
      rec: rec && rec.name,
      labels, groups, kept,
      networkOnly: networkOnly.map((v) => v.name),
    };
  });

  // -------------------------------- clicking text that is not read aloud
  const gap = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const settings = await Say.settings.get();
    const { blocks } = Say.extract.fromDocument(document, settings);
    const reader = new Say.Reader({ doc: document, pageUrl: location.href, settings });
    reader.setBlocks(blocks);

    // The code block is skipped, so it owns no piece. A click inside it must
    // land on the next block that is read, not at the top of the page.
    const code = document.querySelector('pre code').firstChild;
    const loc = Say.extract.locate(blocks, code, 5);
    reader.cursor = 0;
    const started = reader.startFromDom(code, 5, false);
    const tok = reader.tokens[reader.cursor];
    const blockquote = blocks.findIndex((b) => /ocean is patient/.test(b.text));
    return {
      locBlock: loc && loc.block,
      blockquote,
      started,
      landedOn: tok ? reader.blocks[tok.bi].text.slice(0, 30) : null,
      landedBlock: tok ? tok.bi : null,
    };
  });

  // ------------------------------- the two highlight toggles are separate
  const toggles = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const base = await Say.settings.get();
    const make = (over) => {
      const r = new Say.Reader({
        doc: document, pageUrl: 'http://x/toggles',
        settings: Object.assign({}, base, over),
      });
      const { blocks } = Say.extract.fromDocument(document, r.settings);
      r.setBlocks(blocks);
      r.cursor = 12;
      r._highlight();
      const out = { word: !!r.hl.wordRange, sentence: !!r.hl.sentRange };
      r.hl.destroy();
      return out;
    };
    return {
      both: make({ highlightWord: true, highlightSentence: true }),
      sentenceOnly: make({ highlightWord: false, highlightSentence: true }),
      wordOnly: make({ highlightWord: true, highlightSentence: false }),
      neither: make({ highlightWord: false, highlightSentence: false }),
    };
  });

  // ---------------------------------------------------- reading a selection
  const selection = await page.evaluate(async () => {
    const Say = globalThis.Say;
    const settings = await Say.settings.get();
    const sel = window.getSelection();
    const ps = [...document.querySelectorAll('article p')].filter((p) => p.textContent.length > 60);

    const range = document.createRange();
    range.setStart(ps[0].firstChild, 10);
    range.setEnd(ps[1].firstChild, 30);
    sel.removeAllRanges(); sel.addRange(range);
    const { blocks } = Say.extract.fromSelection(sel, settings);

    const rd = new Say.Reader({ doc: document, pageUrl: 'http://x/sel', settings });
    rd.setBlocks(blocks);
    let mapped = 0, wrong = 0;
    rd.cursor = -1;
    for (let gi = 0; gi < rd.tokens.length; gi++) {
      rd._setCursor(gi);
      const t = rd.tokens[gi];
      const want = rd.blocks[t.bi].text.slice(t.s, t.e);
      const got = rd.hl.wordRange ? rd.hl.wordRange.toString() : null;
      if (got === want) mapped++; else wrong++;
    }
    rd.hl.destroy();

    // One text node only.
    const r2 = document.createRange();
    r2.setStart(ps[0].firstChild, 5);
    r2.setEnd(ps[0].firstChild, 25);
    sel.removeAllRanges(); sel.addRange(r2);
    const small = Say.extract.fromSelection(sel, settings);
    const wantSmall = r2.toString();
    sel.removeAllRanges();

    return {
      texts: blocks.map((b) => b.text),
      tokens: rd.tokens.length, mapped, wrong,
      smallBlocks: small.blocks.length,
      smallText: small.blocks.map((b) => b.text).join(' '),
      wantSmall,
      empty: Say.extract.fromSelection(window.getSelection(), settings).blocks.length,
    };
  });

  return { r, click, resume, atEnd, voices, gap, toggles, selection };
});

// ------------------------------------------------------------ word spacing
const spacing = await withPage(async (page) => page.evaluate(async () => {
  const Say = globalThis.Say;
  const settings = await Say.settings.get();
  const { blocks } = Say.extract.fromDocument(document, settings);
  return blocks.map((b) => b.text);
}), 'words.html');

console.log('\nExtraction');
const { r, click, resume } = results;
const joined = r.texts.join('\n');
check('picked the article as root', r.rootTag === 'ARTICLE' || r.rootTag === 'MAIN', 'root=' + r.rootTag);
check('kept the headline', /The cables beneath the sea/.test(joined));
check('kept body prose', /Ninety-nine percent of intercontinental data/.test(joined));
check('kept the blockquote', /The ocean is patient/.test(joined));
check('dropped the nav links', !/\bOpinion\b/.test(joined), joined.match(/.{0,40}Opinion.{0,40}/) || '');
check('dropped the cookie banner', !/We use cookies/.test(joined));
check('dropped the site footer', !/All rights reserved/.test(joined));
check('dropped the skip link', !/Skip to main content/.test(joined));
check('dropped repeated ad markers', !/Advertisement/i.test(joined));
check('dropped the display:none block', !/never be read/.test(joined));
check('dropped the sticky share bar', !/\bTweet\b/.test(joined));
check('dropped the link-dense related list', !/More stories/.test(joined));
check('skipped the code block', !/fleet\.locate/.test(joined));
check('kept the figure caption', /repair ship hauls/i.test(joined));
check('kept list items as separate blocks',
  r.texts.filter((t) => /Telecom consortia|Cloud providers/.test(t)).length === 2);

console.log('\nTables');
check('announced the table shape', /Table: 3 rows, 3 columns/.test(joined), joined.match(/Table:[^\n]*/) || '');
check('named the columns', /Columns: Cable, Owner, Capacity/.test(joined));
check('read the caption', /Selected transatlantic cables/.test(joined));
check('read rows as header: value', /Row 1\. Cable: Marea\. Owner: Microsoft\. Capacity: 200 Tbps\./.test(joined),
  joined.match(/Row 1\.[^\n]*/) || '');
check('read the last row', /Row 3\. Cable: Grace Hopper\. Owner: Google\. Capacity: 350 Tbps\./.test(joined),
  joined.match(/Row 3\.[^\n]*/) || '');

console.log('\nWord-to-DOM mapping');
check('every token mapped or accounted for', r.mismatchCount === 0,
  JSON.stringify(r.mismatches, null, 1));
check('most tokens map to the DOM', r.mapped > 100, 'mapped=' + r.mapped);
check('unmapped tokens are only synthesised table labels',
  Object.keys(r.unmappedKinds).every((k) => k.startsWith('table')),
  JSON.stringify(r.unmappedKinds));
check('utterances tile each block with no gaps', r.unitGaps.length === 0, JSON.stringify(r.unitGaps));
check('tokens are in utterance order', r.tokenOrder);
check('utterances respect the length cap', r.maxUnit <= 400, 'max=' + r.maxUnit);
check('CSS Custom Highlight API available', r.highlightSupported);
check('highlight has a real rectangle', r.rectOk);

console.log('\nClick to start');
check('found the target word', click.found);
check('clicking a word starts on that word', click.word === click.want,
  `got=${click.word} want=${click.want}`);

console.log('\nResume');
check('exact resume on unchanged page', resume.exactGi === resume.wantGi && resume.exactFlag === true,
  JSON.stringify(resume));
check('re-anchors after the page changes', resume.shiftedGi != null && resume.shiftedExact === false,
  JSON.stringify(resume));
check('re-anchored to the same word', resume.wordAfter === resume.wordBefore,
  `${resume.wordAfter} vs ${resume.wordBefore}`);

console.log('\nReading a selection');
const S = results.selection;
check('only the selected paragraphs are read', S.texts.length === 2, JSON.stringify(S.texts));
check('no table scaffolding leaks in',
  !S.texts.some((t) => /^Table:|^Row \d/.test(t)), JSON.stringify(S.texts));
check('no empty labels are spoken',
  !S.texts.some((t) => /: \.|: blank/.test(t)), JSON.stringify(S.texts));
check('every selected word maps to its own characters',
  S.wrong === 0 && S.mapped === S.tokens && S.tokens > 10,
  JSON.stringify({ tokens: S.tokens, mapped: S.mapped, wrong: S.wrong }));
check('a selection inside one text node reads just that text',
  S.smallBlocks === 1 && S.smallText.replace(/\.$/, '') === S.wantSmall,
  JSON.stringify({ got: S.smallText, want: S.wantSmall }));
check('an empty selection reads nothing', S.empty === 0, String(S.empty));

console.log('\nClicking text that is not read');
check('a click in a skipped block resolves forward, not to the top',
  results.gap.locBlock > 0 && results.gap.locBlock === results.gap.blockquote,
  JSON.stringify(results.gap));
check('and playback starts on that next block',
  results.gap.started && /ocean is patient/.test(results.gap.landedOn || ''),
  JSON.stringify(results.gap));

console.log('\nHighlight toggles');
check('both on highlights word and sentence',
  results.toggles.both.word && results.toggles.both.sentence, JSON.stringify(results.toggles.both));
check('sentence highlight works with the word highlight off',
  !results.toggles.sentenceOnly.word && results.toggles.sentenceOnly.sentence,
  JSON.stringify(results.toggles.sentenceOnly));
check('word highlight works with the sentence highlight off',
  results.toggles.wordOnly.word && !results.toggles.wordOnly.sentence,
  JSON.stringify(results.toggles.wordOnly));
check('both off highlights nothing',
  !results.toggles.neither.word && !results.toggles.neither.sentence,
  JSON.stringify(results.toggles.neither));

console.log('\nVoice curation');
const V = results.voices;
check('only on-device en-GB / en-US voices are offered',
  JSON.stringify(V.curated) === JSON.stringify(['Daniel', 'Samantha']), JSON.stringify(V.curated));
check('network voices are hidden', !V.curated.includes('Google US English'));
check('other languages are hidden', !V.curated.includes('Anna') && !V.curated.includes('Karen'));
check('showing everything brings them back', V.all === 6, 'all=' + V.all);
check('an on-device en-US voice is recommended', V.rec === 'Samantha', String(V.rec));
check('the recommendation is marked in the list',
  V.labels.some((l) => /Samantha .* recommended/.test(l)), JSON.stringify(V.labels));
check('System default stays the first choice', V.labels[0] === 'System default', JSON.stringify(V.labels));
check('voices are grouped by language',
  JSON.stringify(V.groups) === JSON.stringify(['en-GB', 'en-US']), JSON.stringify(V.groups));
check('a previously chosen voice is never silently swapped',
  V.kept.value === 'u5' && V.kept.labels.some((l) => /Anna .* not recommended/.test(l)),
  JSON.stringify(V.kept));
check('falls back to network voices when no on-device English exists',
  V.networkOnly.length === 2, JSON.stringify(V.networkOnly));

console.log('\nFinished documents');
check('a finished document does not resume on its last word', results.atEnd.afterFinishing === null,
  JSON.stringify(results.atEnd.afterFinishing));
check('a position within a few words of the end is ignored too', results.atEnd.nearEnd === null,
  JSON.stringify(results.atEnd.nearEnd));
check('a position mid-document still resumes', results.atEnd.middleGi === results.atEnd.wantMiddle,
  JSON.stringify(results.atEnd));

console.log('\nWord spacing across inline markup');
const sp = spacing.join('\n');
check('a word split by <b> stays one word', /Superconductors carry/.test(sp), sp);
check('<wbr> does not split a word', /coaxial current/.test(sp), sp);
check('digits split across spans stay one number', /was 1,234 units/.test(sp), sp);
check('real spaces around inline tags survive', /Spaced out words stay apart/.test(sp), sp);
check('<br> reads as a space', /A line break is a space/.test(sp), sp);
check('trailing space inside italics survives', /Trailing italics then more/.test(sp), sp);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
