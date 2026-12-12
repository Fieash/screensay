/* screensay — optional LLM cleanup pass (off by default, bring your own key).
 *
 * Heuristics in src/core/extract.js already drop nav/header/footer chrome and
 * serialise tables. This pass is for the leftovers: image credits mixed into
 * prose, repeated furniture a selector can't name, and tables or figure data
 * that read badly as "header: value" lists. It sees block text only, never
 * the page's URL, cookies or DOM, and the result is cached per page so a
 * given page costs at most one request.
 *
 * Raw fetch rather than an SDK: this is a zero-build extension, the same code
 * path serves two providers, and the worker must stay small. */
'use strict';
(() => {
  const Say = globalThis.Say;

  const MAX_TEXT = 220;      // chars of each block sent
  const MAX_TOTAL = 24000;   // chars of payload overall
  const TIMEOUT_MS = 20000;

  const SYSTEM = [
    'You clean up text that was scraped from a web page or PDF so a text-to-speech',
    'reader can speak it. You receive numbered blocks in reading order.',
    '',
    'Return ONLY blocks that need changing, as JSON:',
    '{"blocks":[{"i":<block number>,"action":"drop"|"rewrite","text":"<replacement or empty>"}]}',
    '',
    'Use "drop" for text that should not be spoken: running headers and footers,',
    'page numbers, navigation and menu labels, cookie or subscription notices,',
    'share/follow prompts, image credits, advertisement markers, legal boilerplate',
    'repeated on every page, and stray fragments that are not prose.',
    '',
    'Use "rewrite" only when the words are right but the shape is wrong for speech:',
    'a table or data row that should become a short sentence, a heading glued to a',
    'paragraph, hyphenation split across lines, or symbol soup that has a plain',
    'reading. Keep every fact and all the original wording you can; never summarise,',
    'translate, or add commentary.',
    '',
    'Leave ordinary body text, headings, quotes and list items alone — do not list them.',
    'If nothing needs changing, return {"blocks":[]}.',
  ].join('\n');

  const SCHEMA = {
    type: 'object',
    properties: {
      blocks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer' },
            action: { type: 'string', enum: ['drop', 'rewrite'] },
            text: { type: 'string' },
          },
          required: ['i', 'action', 'text'],
          additionalProperties: false,
        },
      },
    },
    required: ['blocks'],
    additionalProperties: false,
  };

  function buildPrompt(blocks) {
    const lines = [];
    let budget = MAX_TOTAL;
    for (const b of blocks) {
      let t = String(b.text || '').replace(/\s+/g, ' ').trim();
      if (t.length > MAX_TEXT) t = t.slice(0, MAX_TEXT) + '…';
      const line = `[${b.i}]${b.kind && b.kind !== 'p' ? ' (' + b.kind + ')' : ''} ${t}`;
      if (line.length > budget) break;
      budget -= line.length;
      lines.push(line);
    }
    return lines.join('\n');
  }

  async function withTimeout(promise, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try { return await promise(ctl.signal); } finally { clearTimeout(timer); }
  }

  function parseLoose(text) {
    if (!text) return null;
    let s = String(text).trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) s = fence[1].trim();
    const open = s.indexOf('{');
    const close = s.lastIndexOf('}');
    if (open > 0 || close < s.length - 1) {
      if (open >= 0 && close > open) s = s.slice(open, close + 1);
    }
    try { return JSON.parse(s); } catch { return null; }
  }

  // ---- providers --------------------------------------------------------
  async function callGemini(cfg, prompt) {
    const model = cfg.model || Say.AI_DEFAULT_MODEL.gemini;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const body = {
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        maxOutputTokens: 8192,
      },
    };
    const res = await withTimeout((signal) => fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify(body),
    }), TIMEOUT_MS);
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
    return parts.map((p) => p.text || '').join('');
  }

  async function callAnthropic(cfg, prompt, structured) {
    const body = {
      model: cfg.model || Say.AI_DEFAULT_MODEL.anthropic,
      max_tokens: 8192,
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
      thinking: { type: 'disabled' },
      output_config: structured
        ? { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } }
        : { effort: 'low' },
    };
    const res = await withTimeout((signal) => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
        // Required for requests issued straight from a browser context.
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(body),
    }), TIMEOUT_MS);
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const err = new Error(`Anthropic ${res.status}: ${detail}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    if (data.stop_reason === 'refusal') throw new Error('Request declined by the model.');
    return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }

  // ---- entry point ------------------------------------------------------
  Say.aiClean = async function aiClean(payload) {
    const s = await Say.settings.get();
    const cfg = s.ai || {};
    if (!cfg.enabled) return { ops: [], skipped: 'disabled' };
    if (!cfg.apiKey) return { ops: [], skipped: 'no-api-key' };
    if (!payload || !Array.isArray(payload.blocks) || !payload.blocks.length) {
      return { ops: [], skipped: 'empty' };
    }

    const model = cfg.model || Say.AI_DEFAULT_MODEL[cfg.provider] || '';
    const cacheKey = 'ai:' + Say.hash([payload.fp, cfg.provider, model].join('|'));
    const hit = await chrome.storage.local.get(cacheKey);
    if (hit[cacheKey]) return { ops: hit[cacheKey].ops || [], cached: true };

    const blocks = payload.blocks.slice(0, cfg.maxBlocks || 220);
    const prompt = buildPrompt(blocks);
    if (!prompt) return { ops: [], skipped: 'empty' };

    let raw;
    try {
      if (cfg.provider === 'anthropic') {
        try {
          raw = await callAnthropic(cfg, prompt, true);
        } catch (e) {
          // Older deployments may not accept output_config.format; retry plain.
          if (e && e.status === 400) raw = await callAnthropic(cfg, prompt, false);
          else throw e;
        }
      } else {
        raw = await callGemini(cfg, prompt);
      }
    } catch (err) {
      return { ops: [], error: String((err && err.message) || err) };
    }

    const parsed = parseLoose(raw);
    const valid = new Set(blocks.map((b) => b.i));
    const ops = [];
    for (const op of (parsed && Array.isArray(parsed.blocks) ? parsed.blocks : [])) {
      const i = Number(op && op.i);
      if (!valid.has(i)) continue;
      if (op.action === 'drop') ops.push({ i, action: 'drop' });
      else if (op.action === 'rewrite' && typeof op.text === 'string' && op.text.trim()) {
        ops.push({ i, action: 'rewrite', text: op.text.trim().slice(0, 2000) });
      }
      if (ops.length >= 400) break;
    }

    await chrome.storage.local.set({ [cacheKey]: { ops, at: Date.now() } });
    return { ops };
  };
})();
