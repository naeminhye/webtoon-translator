# Webtoon Translator

Chrome extension (Manifest V3) that overlays translations on webtoon panels — on-device OCR and translation by default once Chrome’s language model is installed, with optional cloud providers and no required server. Translators annotate panels directly; readers see text overlaid on the original images without modifying any copyrighted content.

## Supported sites

| Site | Status |
|---|---|
| Naver Webtoon (`comic.naver.com`) | Adapter implemented; verify current viewer mode |
| Kakao Page (`page.kakao.com`) | Adapter implemented; verify current viewer mode |
| Ridi (`ridibooks.com`) | Adapter implemented; verify current viewer mode |
| Bomtoon (`bomtoon.com`) | Adapter implemented; verify current viewer mode |
| Lezhin Comics (`lezhin.com`) | Adapter implemented; verify current viewer mode |
| Qtoon (`qtoon.co.kr`) | Adapter implemented; verify current viewer mode |

## Features

### OCR

Three interchangeable engines, picked in Settings → OCR Engine:

- **Tesseract.js** (offline) — Korean LSTM model bundled in `vendor/tesseract/`, no internet required
- **PaddleOCR — in-browser** (offline) — PP-OCRv4 detector + Korean recognizer run locally via ONNX Runtime Web (WebGPU with WASM fallback). Models (~15 MB) aren't bundled in the extension package — they're fetched once from a GitHub Release into the browser's Cache Storage API from the Settings page, which works whether the extension was loaded unpacked or installed from the Chrome Web Store
- **PaddleOCR — self-hosted** (optional) — best Korean accuracy; talks to a small Python/Flask server you run yourself (`server/paddleocr/`). Settings includes an in-page setup guide with one-click downloads for the server files, so it works even without a git checkout
- **Vision LLM OCR+translate** — when OCR confidence is low (tier = `vision` per the difficulty classifier), the crop is sent to the configured BYOK vision LLM for combined OCR + translation in one step

An **OCR Confidence Stats** panel (Settings → OCR Engine) tracks each engine's average self-reported confidence and call count locally on-device, so you can compare how confident each engine tends to be — not a verified accuracy score, since there's no ground truth to check against, just each engine's own certainty.

### Translation

- **Chrome built-in Translator** — default, on-device Korean → Vietnamese/English after downloading the language model in Settings.
- **Google Translate** (free, no key) — optional provider using an unofficial endpoint.
- **Network fallback** — off by default. Explicitly enable it to send recognized text to Google when the selected on-device/BYOK provider fails. BYOK Smart mode explicitly uses Google for easy/medium regions.
- **BYOK LLM** (optional) — bring your own key for OpenAI, Anthropic, or Gemini; enables LLM-quality translation and vision fallback
  - **Presets**: save multiple key/provider/model/mode combos (e.g. "Fast & cheap" vs "High quality") in Settings → Translation & Appearance and switch the active one instantly, without retyping a key

### Bubble detection

- **ONNX text detector** — offline, runs in an offscreen document via ONNX Runtime Web (WebGPU/WASM); initializes and warms its session on first detection; other OCR engines do not initialize this optional model
- **Flood-fill fallback** — always available without the ONNX model; triggered by click position

### Difficulty classifier

Each OCR result is classified before translation. BYOK Smart mode applies the same routing during individual and chapter runs; BYOK Always mode sends all regions to the configured LLM:

| Tier | Trigger | Action |
|---|---|---|
| `easy` | Short text, high confidence | Machine translation (fast) |
| `medium` | Normal text | Machine translation |
| `hard` | Honorifics, complex text | LLM translation (if BYOK configured) |
| `vision` | Low OCR confidence or high skew angle | Vision LLM OCR+translate (if BYOK configured) |

### Storage

- All annotations and OCR stats stored in `chrome.storage.local` — no required server or account; chapter writes are serialized, annotation IDs remain stable across resize, and Vietnamese/English results are stored separately
- Export/import as versioned `.json` per title, including all chapters and languages; credentials are excluded
- OCR confidence stats never leave the device

## Architecture

```
extension/
├── manifest.json
├── background/
│   └── worker.js               Service worker: storage, OCR dispatch (all 4 providers),
│                                 PaddleOCR model download (Cache Storage API), ONNX bubble detection
├── content/
│   ├── bundle.js                Main content script (bundled): UI, OCR pipeline, difficulty classifier
│   ├── adapters/                One adapter per supported site (naver, kakao, ridi, bomtoon, lezhin, qtoon)
│   └── overlay.css              Bubble overlay styles
├── offscreen/
│   ├── ocr.html                 Offscreen document host
│   ├── ocr.js                   Tesseract.js runner (singleton worker)
│   ├── ort-runner.js            ONNX Runtime Web runner (bubble detector)
│   └── paddle-runner.js         ONNX Runtime Web runner (PaddleOCR in-browser: det + rec + CTC decode)
├── popup/
│   ├── popup.html / popup.js    Extension toolbar popup
│   └── settings.html / .js      Settings page (tabbed: General / OCR Engine / Translation & Appearance),
│                                 opened as a full tab, light/dark theme
├── shared/
│   └── llm-adapters.js          BYOK LLM adapters (OpenAI, Anthropic, Gemini) — shared by content + popup
├── models/
│   ├── comic-text-detector.onnx Bubble/text detection model (not committed — fetched via Settings or dev script)
│   ├── paddle-det.onnx          PaddleOCR detector (not committed — fetched via Settings or dev script)
│   ├── paddle-rec-korean.onnx   PaddleOCR Korean recognizer (not committed)
│   └── korean_dict.txt          PaddleOCR recognizer charset (committed)
└── vendor/
    ├── tesseract/                Tesseract.js + Korean LSTM model (offline)
    └── ort/                     ONNX Runtime Web (offline)

server/
└── paddleocr/                   Self-hosted PaddleOCR HTTP server (Flask) — server.py, requirements.txt,
                                   Dockerfile, README.md

scripts/
├── build.js                     Production build: extension/ -> dist/, strips dev-only blocks
└── fetch-paddle-models.py       Dev helper: converts/downloads the two PaddleOCR ONNX models locally
                                   (only needed for "Load unpacked" iteration or to prep the GitHub
                                   Release the in-browser engine downloads from)
```

## Development

### Versioning

`package.json`, `extension/manifest.json`, and the "applies to version …" line in
`docs/privacy-policy.html` must all agree. Run `npm run check:version` after bumping
the version (also enforced automatically by `npm run build`).

### Load the extension

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** → select the `extension/` folder
4. Open any supported webtoon chapter

### Usage

**Read mode** (default):
- Existing translations appear as overlays automatically

**Quick OCR scan:**
1. Press **S** or click the floating scan button
2. Click any panel to auto-detect the speech bubble (ONNX + flood-fill)
3. Or click and drag to manually draw a bounding box
4. OCR runs automatically → translation appears in the overlay
5. Click an existing bubble to edit or delete it

**Pre-translate whole chapter:** click the extension icon → **Pre-translate whole chapter** to scroll through the entire chapter automatically and queue OCR/translation for every detected bubble (same pipeline as auto-detect-while-scrolling, just driven end-to-end), so detected translations are saved for later visits. Original panel images are not downloaded; offline chapter reading still depends on the source website. Paged viewers expose only their current page and require advancing pages manually.

### Settings

Open the extension icon → **Settings** (opens as a full tab, three sub-tabs):

- **General**: auto-detect bubbles toggle, keyboard shortcuts
- **OCR Engine**: Tesseract / PaddleOCR (in-browser) / PaddleOCR (self-hosted), provider-specific
  fields (API key, server URL + setup guide, model download status), and the OCR Confidence Stats panel
- **Translation & Appearance**: Google / BYOK LLM provider, target language, display mode
  (overlay vs. side-by-side), bubble background opacity, translation font

A light/dark theme toggle lives in the top bar and follows your OS preference until you pick one explicitly.

### Export / Import

In the popup: **Export** saves all annotations for the current title as a `.json` file. **Import** loads a previously exported file.

### Self-hosted PaddleOCR server (optional)

For the best Korean OCR accuracy, run the bundled server:

```bash
cd server/paddleocr
pip install -r requirements.txt
python server.py
```

See `server/paddleocr/README.md` for Docker instructions, the HTTP API, and troubleshooting. If you only have the packed extension (no git checkout), Settings → OCR Engine → PaddleOCR (self-hosted) → "Setup guide" has direct download links for all the files you need.

### PaddleOCR in-browser models (optional)

The in-browser engine's models are fetched on demand from Settings (click "Download models" — works for any install type, packed or unpacked). For local development, `scripts/fetch-paddle-models.py` can produce the same files directly into `extension/models/` as a fallback the runner also checks; see `extension/models/README.md` for both paths and known pitfalls (Python version / paddle2onnx compatibility on Windows).

## Notes

- The extension never modifies page content — overlays are injected as separate DOM elements
- Recognized text goes to Google when Google is selected, BYOK Smart mode chooses its machine-translation route, or network fallback is enabled. BYOK receives text and sometimes cropped images; self-hosted OCR receives crops. Model and font downloads also use the network.
- Cross-origin crops that cannot be read from the DOM are fetched in the service worker and returned to the vision routing path. Some authenticated/hotlink-protected CDN configurations may still reject fetches.


## Reliability and tests

Run `npm test` for dependency-free Node regression tests, including a production build check.
Server transport tests use Flask, Pillow, and NumPy without downloading PaddleOCR models:

```powershell
python -m venv .venv-test
.venv-test\Scripts\python -m pip install flask==3.0.3 pillow numpy
.venv-test\Scripts\python -B -m unittest discover -s tests -p "test_*.py"
```

See [docs/testing.md](docs/testing.md) for the test boundary and browser smoke checks.
The active content implementation is hand-maintained in `extension/content/bundle.js`.
The modular `content/index.js`, adapters, and annotation-engine files are historical
prototypes and are excluded from production; changing them does not update the extension.

Annotations written by older releases acquire stable IDs when loaded. Their existing
language tags are preserved: the previous hardcoded Vietnamese tag cannot be safely
reclassified automatically. Export a backup before large annotation edits.

Downloaded models have a locally recorded SHA-256 corruption check. This is not a
publisher signature; GitHub HTTPS/versioned release assets remain the trust boundary.
Chapter jobs live in memory and do not resume after browser/tab closure. Accuracy and
site compatibility require real-corpus and current-site testing; unit tests do not certify them.
