# screensay

screensay is a Chrome extension. It reads a web page or a PDF aloud. It
highlights each word at the moment the voice speaks that word. The extension is
free, its completey built with Claude. I wanted to make this because I read faster
with TTS and just wanted something that goes up to 4x speed.

```
┌─────────────────────────────────────────────────────────────┐
│  ⏮  ▶  ⏭  │  −  1.75×  +  │  ▬▬▬▬▬▬▬▬▭▭▭  block 7 of 41   × │
└─────────────────────────────────────────────────────────────┘
```

## What it does

- **Correct word highlight.** screensay uses the CSS Custom Highlight API. It
  does not change the page. Your layout, your scripts and your text selection
  stay as they are.
- **Click a word to start there.** This works on a web page and inside a PDF.
- **Speed from 0.5× to 4×**, in steps of 0.05. You can change the speed during
  playback.
- **Reliable voices only.** The voice list shows the on-device en-GB and en-US
  voices of your system. screensay marks one voice as recommended. One checkbox
  adds every other installed voice.
- **PDF support.** Chrome does not let an extension read its own PDF viewer, so
  screensay supplies a viewer that uses PDF.js. The viewer skips running headers,
  running footers and page numbers. It joins a word that a line break divides.
- **No page furniture.** screensay skips navigation, site headers, site footers,
  cookie banners, share bars, related-article lists, repeated advertisement
  labels and screen-reader duplicates.
- **Tables as sentences.** screensay reads a table row as
  `Row 2. Cable: Dunant. Owner: Google. Capacity: 250 Tbps.`
- **It remembers your position** on each page. If the page changed since your
  last visit, screensay finds your place again from the words around it.
- **Small.** screensay uses no framework and no bundler. The extension contains
  about 4,300 lines of code. No code runs on a page until you ask for it.

## Install

screensay is not in the Chrome Web Store. Install it from the source:

1. Clone this repository, or download the ZIP file and expand it.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the repository folder.

screensay needs Chrome 116 or later.

For PDF files on your disk, open the **Details** page of screensay at
`chrome://extensions` and enable **Allow access to file URLs**. The **Open…**
button of the PDF viewer works without this permission.

## How to use it

Click the toolbar icon of screensay on any page. screensay loads the reader and
shows the control bar. Click play, or click the word where you want to start.

| Key | Action |
| --- | --- |
| `Alt+R` | Play or pause |
| `Alt+Shift+R` | Stop |
| `Alt+←` / `Alt+→` | Previous or next sentence |
| `Alt+↑` / `Alt+↓` | Faster or slower |
| Click a word | Start at that word |
| `Alt+click` | Start at that word, also on a link or a button |

To change these keys, open `chrome://extensions/shortcuts`.

The right-click menu contains **Read selection aloud** and **Read page from
here**. On a link to a PDF file, it contains **Open this PDF in the screensay
reader**.

The popup contains the controls that you use during playback: speed, voice,
page scroll and table reading. A change to a checkbox applies immediately, and
it applies in every open tab.

### If screensay stops

Click **Reset the reader** at the bottom of the popup. screensay deletes the
speech engine, creates a new engine, and loads the reader again on the current
page. A page refresh cannot do this, because the speech engine is separate from
the page and continues after a refresh. Your settings and your saved positions
remain. The button becomes amber when the reader reports a problem.

## Which voice to select

Select an on-device voice. screensay shows only on-device voices by default and
marks the best one as **recommended**. On macOS, select Samantha for en-US or
Daniel for en-GB. On Windows, select Microsoft Zira or David for en-US, and
Hazel or George for en-GB.

screensay hides the networked "Google …" voices of Chrome for two reasons.
These voices report no word boundaries, so screensay must calculate the
highlight from the speech rate. These voices can also stop during a long
utterance or after a fast restart.

When screensay calculates the highlight, the popup and the control bar show
`timed sync`. screensay measures the characters per second of each completed
utterance and corrects the position at each utterance boundary. The result is an
estimate.

To use another language or a networked voice, open **Settings → Voice** and
enable **Show every installed voice**. screensay never replaces a voice that you
selected.

## PDF files

Open the popup on a PDF tab and click **Open in screensay reader**. Chrome asks
for access to that site on the first use, because the reader must read the file
itself.

To open every PDF link in the reader, open **Settings → PDFs** and enable the
option. This option needs permission to observe navigation. screensay therefore
disables it by default.

A scanned PDF contains no text layer. screensay reports this and reads nothing.
screensay does not do OCR.

## How the word highlight stays correct

screensay divides the text into blocks. Each block is one paragraph. For each
run of non-space characters, the block records the exact text node and the exact
offset in the DOM. Collapsed spaces, inline markup and generated table labels
therefore cannot move the highlight.

Markup that divides a word stays one word. Examples are
`Super<b>conductors</b>`, `co<wbr>axial` and `<span>1</span>,<span>234</span>`.
In a PDF, a word that a line break divides highlights in both halves.

screensay cuts each block into short utterances at sentence boundaries. The
voice reports a word boundary as a character index. screensay maps that index
back through the block record to a DOM range.

The test suite replays every word of a web page and of a PDF through this path.
It asserts that the highlighted characters are the characters that the voice
speaks.

## Optional AI cleanup

screensay disables this feature by default. The rules above skip most page
furniture. For the remainder, **Settings → Optional AI cleanup** sends the block
text to a fast model. Select Google Gemini Flash or Anthropic Claude Haiku, and supply
your own API key.

screensay sends the block text only. It sends no URL, no cookies, no DOM and no
page identity. screensay makes one request for each page and stores the result.
Chrome asks for permission to contact that one API host. The provider bills the
usage to your key. Chrome stores the key only in the extension storage of this
browser.

When the model rewrites a block, screensay highlights that block as one
paragraph. The rewritten words no longer match the DOM, so a word highlight
would be wrong.

## Settings

The settings page contains:

- Voice, and the option to show every installed voice.
- Speed, pitch and volume.
- The highlight colours, and which parts to highlight.
- Page scroll, the on-page control bar and click-to-start.
- Main-content extraction, page furniture, tables and code blocks.
- Utterance length.
- Saved positions, and a button that deletes every one of them.
- PDF interception.
- Optional AI cleanup.

The page also contains a voice test. It reports whether the selected voice gives
a correct highlight or a calculated highlight.

## Permissions

| Permission | Reason |
| --- | --- |
| `activeTab` and `scripting` | Load the reader into the tab that you clicked. screensay loads no code into any other tab, and no code before you ask. |
| `storage` | Store the settings and the saved positions. |
| `offscreen` | Hold the speech engine. The audio then continues when you change tabs, and when Chrome restarts the service worker. |
| `contextMenus` | Supply the three right-click commands. |
| Site access, optional, requested for one site | Let the PDF reader read a PDF file from the site that holds it. |
| `webNavigation`, optional | Needed only when you enable automatic PDF interception. |

screensay collects no analytics and sends no telemetry. screensay makes no
network request unless you enable the AI cleanup.

## Limits

- Chrome blocks extensions on `chrome://` pages, on the Chrome Web Store and on
  the pages of other extensions. screensay cannot run there.
- A scanned PDF needs OCR. screensay does not do OCR.
- A networked voice gives a calculated highlight, not a correct one. This is the
  reason that screensay hides these voices.
- A change of speed or of voice restarts the current utterance. Chrome cannot
  change either value during an utterance. screensay continues from the
  highlighted word.
- Pause stops the voice and starts again from the same word, so that word is
  spoken twice. screensay does not use Chrome's own pause, which is shared by
  every tab and can leave the speech engine permanently stuck.
- The popup loads the reader into the page, so the control bar becomes visible.
  Click `×` to close it.
- One tab reads at a time. When you start in a second tab, the first tab stops.
- screensay reads the main frame only. It does not read text in an iframe.

## Project layout

```
manifest.json
src/
  common/const.js        settings, messages, saved positions, voice rules
  core/
    tokenize.js          words, sentences and utterances (Intl.Segmenter)
    extract.js           DOM to blocks, furniture rules, table text
    highlight.js         CSS Custom Highlight API
    reader.js            playback, word sync, saved positions
  content/content.js     page host: control bar, click-to-start, keys
  bg/service-worker.js   router, speech engine lifecycle, PDF routing
  bg/ai-clean.js         optional AI cleanup
  offscreen/             the speech engine (SpeechSynthesis)
  pdf/
    pdftext.js           PDF text items to lines to paragraphs (no DOM)
    viewer.js            PDF.js viewer, text layer, toolbar
  popup/  options/       user interface
vendor/                  PDF.js (Apache 2.0), its fonts and its CMaps
test/                    see below
```

The shared modules are classic scripts. Each one adds to one global object,
`Say`. screensay therefore needs no bundler and no build step. `./build.sh` only
creates the ZIP file.

## Development

```sh
cd test
npm install                 # puppeteer-core
npm run setup               # Chrome for Testing
npm test                    # every suite
npm run test:core           # extraction, word mapping, voices, saved positions
npm run test:pdf            # the PDF pipeline against a generated PDF
npm run test:e2e            # the extension inside Chrome, with real audio
```

Chrome for Testing is necessary, because release Chrome rejects
`--load-extension`.

The suite contains 136 checks. The end-to-end suite loads the extension into
Chrome. It starts the service worker and the speech engine. It injects the
reader and speaks with a real system voice. It asserts that the highlight
follows the audio. It then opens the PDF viewer on a real PDF file. It asserts
that every word on page one highlights its own glyphs.

`test/fixtures/make_pdf.py` writes the test PDF. The file contains running
headers, page numbers, a word that a line break divides, multi-line paragraphs
and a heading. The script uses the Python standard library only.

## Licence

MIT. The `vendor/` folder holds PDF.js from Mozilla, under the Apache 2.0
licence.
