# Regression testing

Use Node 22 or newer. `npm test` runs the production build and the Node test suite;
the tests use built-in Node modules and do not require installing npm dependencies.
`npm run check:version` checks the manifest, package, and privacy-policy versions.

Server tests need only Flask, Pillow, and NumPy. They replace inference with a fixture
and do not install PaddleOCR or download models:

```powershell
python -m venv .venv-test
.venv-test\Scripts\python -m pip install flask==3.0.3 pillow numpy
.venv-test\Scripts\python -B -m unittest discover -s tests -p "test_*.py"
```

After activating that environment, `npm run test:server` runs the same Python suite.
GitHub Actions runs both suites on Node 22/Python 3.11.

## Automated coverage

- Concurrent save/delete/clear operations, clear-generation checks, quota failures,
  legacy annotation migration, stable resize IDs, and language-specific loads.
- Backup export without credentials, repeat imports, and validation before writes.
- Multiline and incomplete batch replies, smart/vision routing, empty OCR vision
  recovery, empty-translation failures, cancellation, and duplicate retry prevention.
- Provider RPC without passing keys from the page, configured-credential selection,
  optional host permissions, truncated responses, and Google transport errors.
- Offscreen singleton creation/recreation, inference deadlines, global Tesseract
  serialization, initialization recovery, background-created vision crops, and stats resets.
- Missing-detector pause/resume, lazy initialization, bundled-model discovery, reader notifications,
  stale detector generations, downloaded-model validation, production developer-tool
  stripping, and packaged runtime dependency presence.
- Server NumPy polygon results, input limits, origin restrictions, token auth,
  readiness, and reading-order aggregation.

## Browser smoke checks before publishing

Load `dist/` as an unpacked extension. These checks require an actual Chrome profile,
current site access, downloaded models, and any provider keys under test. Unit tests
do not establish current-site compatibility, GPU support, model accuracy, or cloud API compatibility.

| Scenario | Expected result |
|---|---|
| Open a supported site's catalog, then navigate into two chapters without reloading | Controls activate only in recognized readers; annotations remain associated with the correct chapter |
| Open two reader tabs, then switch the extension off | Both tabs remove controls/overlays and stop creating jobs |
| Run OCR in two tabs, then edit/delete/clear annotations | No mixed OCR results or lost writes; stale jobs cannot repopulate a cleared chapter |
| Translate to Vietnamese, change to English, then return to Vietnamese | Separate results appear; resizing preserves the annotation ID |
| Disable network fallback and make on-device translation unavailable | A retryable error appears; no Google translation request is sent |
| BYOK Smart mode: translate easy/hard/low-confidence regions individually and in a chapter run | The same routes are used; vision receives the crop even on a tainted-canvas host |
| Run chapter translation on an inner-scrolling reader and a canvas reader | The actual scroll root advances; only adapter panels are detected |
| Switch chapters during inference; resize or reuse an image node while queued | Late detections/results do not appear in the new chapter |
| Fail a provider request or return incomplete output | Failed regions remain retryable and are not saved/countable as translated |
| Export a title, clear it, then import its backup twice | Annotations restore without duplicates or credentials in the file |
| Change opacity, font, and overlay/side-by-side mode | Existing annotations rerender with their saved colors and selected appearance |
| Remove a downloaded model, then retry detection/OCR | The old inference session is released and setup instructions appear |
| Run a token-protected OCR server | Access requires the configured token and permission for its specific origin |

Paged readers still require manual page advancement. Chapter processing stores
annotations rather than original images and does not provide durable job resume.
Model downloads use HTTPS and locally stored SHA-256 digests to detect cache corruption;
the digest is not a publisher signature. Test accuracy with a labeled, representative
corpus using the benchmark harness rather than confidence averages.
