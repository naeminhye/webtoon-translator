# PaddleOCR server

Self-hosted OCR backend for the **PaddleOCR** engine option in the Webtoon
Translate extension. PP-OCR's Korean models are noticeably more accurate on
webtoon dialogue than Tesseract — the trade-off is that you run
a small local server yourself.

The extension talks to it at `http://127.0.0.1:8868` by default; a different
URL can be set in the extension popup (Settings → OCR Engine → PaddleOCR).

> **Don't have this repository checked out?** Open the extension's Settings
> popup → OCR Engine → PaddleOCR (self-hosted) → "Setup guide" — it has the
> same instructions and download links for `server.py`, `requirements.txt`,
> `Dockerfile` and this README, so you don't need git installed. (The links
> download the files in this directory straight from GitHub — this directory
> is the single canonical source; nothing is bundled inside the extension
> package.)

## Run natively

Requires Python 3.9–3.12. (Downloaded the files individually from the
extension popup instead of cloning this repo? Save all four into one folder
and skip the `cd server/paddleocr` step below — run the rest from that
folder.)

<details open><summary><b>Linux / macOS</b></summary>

```bash
cd server/paddleocr
python3 -m venv .venv && source .venv/bin/activate   # optional but recommended
pip install -r requirements.txt
python server.py
```

</details>

<details><summary><b>Windows (PowerShell / cmd)</b></summary>

```bat
cd server\paddleocr
python -m venv .venv && .venv\Scripts\activate
pip install -r requirements.txt
python server.py
```

</details>

The first OCR request downloads the Korean PP-OCR models (~30–60 MB) to
`~/.paddlex` — expect it to take a minute. Pass `--preload` to do that at
startup instead. After that, requests are fast (CPU-only is fine).

## Run with Docker

```bash
cd server/paddleocr
docker build -t webtoon-paddleocr .
docker run --rm -p 127.0.0.1:8868:8868 -e WT_OCR_TOKEN=replace-with-a-long-random-token webtoon-paddleocr
```

Models are baked into the image. Enter the same token in Settings → OCR Engine → Server token, then click Allow access to this server. Set `WT_OCR_TOKEN` before starting the server whenever binding beyond localhost; network binding without a token is rejected. Use HTTPS for remote servers so crops and tokens are protected in transit.

## Sanity test

```bash
curl -s http://127.0.0.1:8868/health
# {"engine":"paddleocr","lang":"korean","ok":true,"ready":false}

curl -s -X POST http://127.0.0.1:8868/ocr \
  -H 'Content-Type: application/json' \
  -d "{\"image\": \"$(base64 -w0 some-korean-text.png)\"}"
# {"ok":true,"text":"...","confidence":97.3,"lines":[...]}
```

## API

| Route | Method | Body | Response |
|---|---|---|---|
| `/health` | GET | – | `{"ok": true, "engine": "paddleocr", "lang": "korean"}` |
| `/ocr` | POST | `{"image": "<base64 or data: URL>"}` | `{"ok": true, "text", "confidence", "lines"}` or `{"ok": false, "error"}` |

- `text` — detected lines joined in reading order (top→bottom, left→right).
- `confidence` — average recognition score on a **0–100** scale, `null` if no
  text was found.
- `lines` — per-line `{text, confidence, box: [x1, y1, x2, y2]}`.
- Requests are limited to 8 MB and decoded images to 16 million pixels. Web-page origins are rejected; extension origins receive explicit CORS headers. `/health` reports `ready` separately from liveness.
- OCR failures return `"ok": false` with HTTP 200; non-200 statuses mean
  transport-level problems.

## Troubleshooting

- **`PaddlePredictorOption.__init__() takes 1 positional argument but 2 were
  given`** at startup — your environment resolved a `paddlex` version newer
  than the one `paddleocr==3.1.0` expects (paddleocr's own dependency
  constraint is unbounded: `paddlex>=3.1.0`). Fix: reinstall from
  `requirements.txt`, which now pins `paddlex==3.1.0` too —
  `pip install -r requirements.txt` will downgrade it. If you're in an
  existing venv and pip doesn't downgrade automatically, force it:
  `pip install --force-reinstall paddlex==3.1.0`.

## Notes

- **Security**: the server binds `127.0.0.1` and has no authentication.
  `--host 0.0.0.0` (what the Docker image uses) exposes it to your network —
  only do that on a network you trust.
- **Custom/LAN URLs**: the extension has host permission for
  `localhost`/`127.0.0.1` on any port. Any other host works too because every
  response carries `Access-Control-Allow-Origin: *`.
- **Language**: models are pinned to Korean (`OCR_LANG` in `server.py`) since
  the extension targets Korean webtoons.


## Transport regression tests

From the repository root, install Flask, Pillow, and NumPy in an isolated virtual
environment, then run `python -B -m unittest discover -s tests -p "test_*.py"`.
These tests stub inference and never import PaddleOCR or download its models.
Actual model compatibility/accuracy still needs a real inference smoke test using
the Python version supported by `requirements.txt`.
