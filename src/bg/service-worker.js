/* screensay: service worker.
 * Thin router: owns the offscreen speech engine's lifecycle, relays reader
 * commands and engine events, injects the reader on demand, opens PDFs in the
 * bundled viewer, and makes the optional LLM cleanup request (which needs a
 * privileged context for cross-origin fetch). */
'use strict';
importScripts('../common/const.js', 'ai-clean.js');

const Say = globalThis.Say;
const M = Say.MSG;

const CONTENT_FILES = [
  'src/common/const.js',
  'src/core/tokenize.js',
  'src/core/extract.js',
  'src/core/highlight.js',
  'src/core/reader.js',
  'src/content/content.js',
];

// ---- offscreen engine ---------------------------------------------------
const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
let creatingOffscreen = null;

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Speaks page text aloud and reports word boundaries, so audio keeps playing across tab switches.',
  }).catch((err) => {
    if (!/single offscreen|already exists/i.test(String(err && err.message))) throw err;
  }).finally(() => { creatingOffscreen = null; });
  return creatingOffscreen;
}

async function toEngine(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage(Object.assign({ target: Say.TARGET.ENGINE }, msg));
}

let resetting = false;

/**
 * The "it is stuck" button. Stops every reader, throws the speech engine away
 * and builds a new one. That is the only way to clear a wedged
 * SpeechSynthesis queue. It then reloads the reader on this tab.
 * Settings and saved positions are untouched.
 */
async function hardReset(tabId) {
  resetting = true;
  try {
    // Wait for the readers to let go before the engine is torn down, or
    // their parting stop would recreate the document we are closing.
    await Promise.all([...ports.keys()].map((id) =>
      chrome.tabs.sendMessage(id, {
        target: Say.TARGET.READER, type: M.READER_CMD, cmd: 'reset',
      }).catch(() => {})));
    activeTabId = null;
    try { await chrome.offscreen.closeDocument(); } catch { /* none open */ }
    await ensureOffscreen();
  } finally {
    resetting = false;
  }
  // The engine was rebuilt either way; whether this particular tab can host
  // a reader is a separate question.
  const reader = tabId == null ? true : await ensureReader(tabId);
  return { ok: true, reader };
}

// ---- reader ports -------------------------------------------------------
/** tabId -> port. One reader speaks at a time; others are told to stop. */
const ports = new Map();
let activeTabId = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'screensay-reader') return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : -1;
  const prev = ports.get(tabId);
  if (prev && prev !== port) { try { prev.disconnect(); } catch {} }
  ports.set(tabId, port);

  port.onMessage.addListener(async (msg) => {
    if (!msg || !msg.type || resetting) return;
    if (msg.type === M.ENGINE_PING) { await ensureOffscreen(); return; }
    if (msg.type === M.ENGINE_SPEAK && msg.reset) {
      // Taking over playback: silence any other tab's reader.
      if (activeTabId != null && activeTabId !== tabId) stopTab(activeTabId);
      activeTabId = tabId;
    }
    // Only the tab that currently owns playback may drive the engine. The
    // reader we just told to stop will answer with its own stop, and that
    // must not reach the engine: it would cancel the tab that just took over
    // and leave it highlighting words over silence.
    if (activeTabId !== tabId) return;
    try { await toEngine(msg); } catch { /* engine gone; next command recreates it */ }
  });

  port.onDisconnect.addListener(() => {
    if (ports.get(tabId) === port) ports.delete(tabId);
    if (activeTabId === tabId) {
      activeTabId = null;
      toEngine({ type: M.ENGINE_STOP }).catch(() => {});
    }
  });
});

function stopTab(tabId) {
  chrome.tabs.sendMessage(tabId, { target: Say.TARGET.READER, type: M.READER_CMD, cmd: 'stop' })
    .catch(() => {});
}

/** Engine events arrive here and go to whichever reader is playing. */
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || msg.target !== Say.TARGET.SW) return;

  const port = activeTabId != null ? ports.get(activeTabId) : null;
  if (port) {
    try { port.postMessage(msg); } catch { ports.delete(activeTabId); }
  }
  if (respond) respond({ ok: true });
});

// ---- injection ----------------------------------------------------------
async function ensureReader(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { target: Say.TARGET.READER, type: 'ping' });
    if (res && res.pong) return true;
  } catch { /* not injected yet */ }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: CONTENT_FILES,
    });
    return true;
  } catch (err) {
    console.warn('[screensay] cannot inject into this tab:', err && err.message);
    return false;
  }
}

async function sendToReader(tabId, payload) {
  const ok = await ensureReader(tabId);
  if (!ok) return { ok: false, error: 'This page does not allow extensions to run.' };
  try {
    return await chrome.tabs.sendMessage(tabId, Object.assign({ target: Say.TARGET.READER }, payload));
  } catch (err) {
    // Injected, but its listener is not up yet.
    return { ok: false, error: 'Still loading the page text\u2026', retry: true };
  }
}

// ---- PDFs ---------------------------------------------------------------
const PDF_RE = /\.pdf(?:[?#]|$)/i;

function viewerUrlFor(url) {
  return chrome.runtime.getURL('src/pdf/viewer.html') + '?file=' + encodeURIComponent(url);
}

async function openPdf(url, tabId) {
  const target = viewerUrlFor(url);
  if (tabId != null) await chrome.tabs.update(tabId, { url: target });
  else await chrome.tabs.create({ url: target });
}

/** Registered unconditionally so the event can wake a sleeping worker; the
 *  handler itself checks whether the user asked for interception. */
async function onBeforeNav(details) {
  if (details.frameId !== 0) return;
  const url = details.url || '';
  if (!/^https?:/i.test(url) || !PDF_RE.test(url)) return;
  if (url.startsWith(chrome.runtime.getURL(''))) return;
  const s = await Say.settings.get();
  if (!s.pdfAutoOpen) return;
  openPdf(url, details.tabId).catch(() => {});
}

function syncPdfInterception() {
  // `chrome.webNavigation` only exists once the optional permission is
  // granted, so re-attach when that changes as well as at startup.
  if (!chrome.webNavigation) return;
  if (!chrome.webNavigation.onBeforeNavigate.hasListener(onBeforeNav)) {
    chrome.webNavigation.onBeforeNavigate.addListener(onBeforeNav);
  }
}

syncPdfInterception();

// ---- commands & menus ---------------------------------------------------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'ss-read-selection', title: 'Read selection aloud', contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: 'ss-read-from-here', title: 'Read page from here', contexts: ['page', 'selection'],
    });
    chrome.contextMenus.create({
      id: 'ss-open-pdf', title: 'Open this PDF in the screensay reader', contexts: ['link'],
      targetUrlPatterns: ['*://*/*.pdf', '*://*/*.PDF', '*://*/*.pdf?*'],
    });
  });
  syncPdfInterception();
});

chrome.runtime.onStartup.addListener(syncPdfInterception);
chrome.permissions.onAdded.addListener(syncPdfInterception);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'ss-open-pdf' && info.linkUrl) {
    await openPdf(info.linkUrl, null);
    return;
  }
  if (!tab || tab.id == null) return;
  if (info.menuItemId === 'ss-read-selection') {
    await sendToReader(tab.id, { type: M.READER_CMD, cmd: 'readSelection' });
  } else if (info.menuItemId === 'ss-read-from-here') {
    await sendToReader(tab.id, { type: M.READER_CMD, cmd: 'readFromContextPoint' });
  }
});

chrome.commands.onCommand.addListener(async (cmd) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id == null) return;
  if (cmd === 'open-pdf-reader') {
    if (tab.url && PDF_RE.test(tab.url)) await openPdf(tab.url, tab.id);
    return;
  }
  const map = { 'toggle-read': 'toggle', 'stop-read': 'stop' };
  if (map[cmd]) await sendToReader(tab.id, { type: M.READER_CMD, cmd: map[cmd] });
});

// ---- popup / options API ------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || msg.target !== Say.TARGET.SW + ':api') return;

  (async () => {
    switch (msg.type) {
      case M.GET_VOICES: {
        try {
          const res = await toEngine({ type: M.GET_VOICES });
          respond(res || { voices: [] });
        } catch (e) {
          respond({ voices: [], error: String(e && e.message) });
        }
        return;
      }
      case M.ENSURE_READER: {
        const ok = await ensureReader(msg.tabId);
        respond({ ok });
        return;
      }
      case M.READER_CMD: {
        respond(await sendToReader(msg.tabId, { type: M.READER_CMD, cmd: msg.cmd, args: msg.args }));
        return;
      }
      case M.OPEN_PDF: {
        await openPdf(msg.url, msg.tabId);
        respond({ ok: true });
        return;
      }
      case M.RESET_ENGINE: {
        // Rebuild only the speech engine, leaving the readers alone.
        resetting = true;
        try {
          try { await chrome.offscreen.closeDocument(); } catch { /* none open */ }
          await ensureOffscreen();
        } finally { resetting = false; }
        respond({ ok: true });
        return;
      }
      case M.HARD_RESET: {
        respond(await hardReset(msg.tabId));
        return;
      }
      case M.AI_CLEAN: {
        respond(await Say.aiClean(msg.payload));
        return;
      }
      default:
        respond({ ok: false, error: 'unknown request ' + msg.type });
    }
  })().catch((err) => respond({ ok: false, error: String((err && err.message) || err) }));

  return true;  // async
});

// Keep the engine warm while a reader is connected.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (ports.has(tabId)) ports.delete(tabId);
  if (activeTabId === tabId) {
    activeTabId = null;
    toEngine({ type: M.ENGINE_STOP }).catch(() => {});
  }
});
