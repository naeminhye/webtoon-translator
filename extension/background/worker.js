import '../shared/annotations.js';
import '../shared/llm-adapters.js';
import '../shared/model-manifest.js';

/**
 * background/worker.js — chrome.storage.local persistence + OCR/translation pipeline
 */

// Extension requests cannot impersonate the page's origin using Fetch's
// same-origin-only referrer option. Use host permissions and explicit errors.
function _fetchImage(imageUrl) {
  if (!/^https?:\/\//.test(imageUrl || '')) throw new Error('Panel image URL is unavailable');
  return fetch(imageUrl, { credentials: 'include', signal: AbortSignal.timeout(30000) }).then(response => {
    if (!response.ok) throw new Error(`Panel image HTTP ${response.status}`);
    return response;
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const respondError = err => sendResponse({ ok: false, error: err.message || String(err) });
  switch (message.type) {
    case 'SAVE_TRANSLATIONS':   handleSave(message.payload).then(sendResponse).catch(respondError);   return true;
    case 'LOAD_TRANSLATIONS':   handleLoad(message.payload).then(sendResponse).catch(respondError);   return true;
    case 'DELETE_ANNOTATION':   handleDelete(message.payload).then(sendResponse).catch(respondError); return true;
    case 'CLEAR_CHAPTER':       handleClear(message.payload).then(sendResponse).catch(respondError);  return true;
    case 'LLM_REQUEST':
      handleLlmRequest(message.payload).then(sendResponse).catch(respondError); return true;
    case 'TRANSLATE_TEXT':
      handleGoogleTranslate(message.payload).then(sendResponse).catch(respondError); return true;
    case 'GET_STORAGE_USAGE':
      chrome.storage.local.getBytesInUse(null).then(usage => sendResponse({ ok: true, usage, quota: chrome.storage.local.QUOTA_BYTES })).catch(respondError); return true;
    case 'EXPORT_CHAPTER':
      handleExport(message.payload).then(sendResponse).catch(respondError); return true;
    case 'IMPORT_FILE':
      handleImport(message.payload).then(sendResponse).catch(respondError); return true;
    case 'OCR_REGION':
      handleOcr(message.payload)
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
      return true;
    case 'OCR_STITCH':
      handleOcrStitch(message.payload)
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
      return true;
    case 'CROP_IMAGE':
      handleCropImage(message.payload)
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
      return true;
    case 'DETECT_BUBBLES':
      handleDetectBubbles(message.payload)
        .then(sendResponse)
        .catch(err => sendResponse({ error: err.message || String(err), boxes: [], tileIndex: message.payload?.tileIndex }));
      return true;
    case 'OCR_STATUS':
      // Relay engine progress from the offscreen document to content scripts
      // (runtime.sendMessage never reaches content scripts directly)
      chrome.tabs.query({
        url: [
          'https://comic.naver.com/*', 'https://m.comic.naver.com/*',
          'https://page.kakao.com/*', 'https://ridibooks.com/*',
          'https://www.bomtoon.com/*', 'https://www.lezhin.com/*', 'https://www.qtoon.co.kr/*',
        ],
      }, (tabs) => {
        for (const tab of tabs) {
          if (tab.id != null) {
            chrome.tabs.sendMessage(tab.id, message, () => void chrome.runtime.lastError);
          }
        }
      });
      return false;
    case 'PADDLE_MODELS_STATUS':
      paddleModelsStatus().then(sendResponse).catch(respondError);
      return true;
    case 'PADDLE_MODELS_DOWNLOAD':
      paddleModelsDownload().then(sendResponse).catch(respondError);
      return true;
    case 'PADDLE_MODELS_CLEAR':
      paddleModelsClear().then(sendResponse).catch(respondError);
      return true;
    case 'COMIC_DETECTOR_STATUS':
      comicDetectorStatus().then(sendResponse).catch(respondError);
      return true;
    case 'COMIC_DETECTOR_DOWNLOAD':
      comicDetectorDownload().then(sendResponse).catch(respondError);
      return true;
    case 'COMIC_DETECTOR_CLEAR':
      comicDetectorClear().then(sendResponse).catch(respondError);
      return true;
    case 'DISCARD_OCR_STAT':
      // Awaited + sendResponse (not fire-and-forget) for the same reason
      // recordOcrStat's own call site is awaited: an un-awaited storage
      // write here could race the service worker being torn down as idle.
      discardOcrStat(message.payload?.provider, message.payload?.confidence)
        .then(() => sendResponse({ ok: true })).catch(respondError);
      return true;
    case 'GET_OCR_STATS':
      chrome.storage.local.get({ [OCR_STATS_KEY]: {} })
        .then(stored => sendResponse({ ok: true, stats: stored[OCR_STATS_KEY] })).catch(respondError);
      return true;
    case 'RESET_OCR_STATS':
      resetOcrStats()
        .then(() => sendResponse({ ok: true })).catch(respondError);
      return true;
    case 'SAVE_BATCH_RUN_STAT':
      recordBatchRunStat(message.payload).then(() => sendResponse({ ok: true })).catch(respondError);
      return true;
    case 'GET_BATCH_RUN_STATS':
      chrome.storage.local.get({ [BATCH_RUN_STATS_KEY]: {} })
        .then(stored => sendResponse({ ok: true, stats: stored[BATCH_RUN_STATS_KEY] })).catch(respondError);
      return true;
    case 'RESET_BATCH_RUN_STATS':
      resetBatchStats()
        .then(() => sendResponse({ ok: true })).catch(respondError);
      return true;
  }
});

// Bitmap cache for tile compositing — adjacent tiles overlap by 128px, so the
// same webtoon image is typically needed by 2+ tiles. Small LRU keyed by URL.
const _tileBitmapCache = new Map(); // url → ImageBitmap
const TILE_BITMAP_CACHE_MAX = 8;

async function _getTileBitmap(url) {
  if (_tileBitmapCache.has(url)) {
    const bmp = _tileBitmapCache.get(url);
    _tileBitmapCache.delete(url); // refresh LRU order
    _tileBitmapCache.set(url, bmp);
    return bmp;
  }
  const res    = await _fetchImage(url);
  const blob   = await res.blob();
  const bitmap = await createImageBitmap(blob);
  _tileBitmapCache.set(url, bitmap);
  if (_tileBitmapCache.size > TILE_BITMAP_CACHE_MAX) {
    const [oldestUrl, oldest] = _tileBitmapCache.entries().next().value;
    _tileBitmapCache.delete(oldestUrl);
    oldest.close();
  }
  return bitmap;
}

// Composites the tile in the service worker (cross-origin fetch is allowed
// here via host_permissions, so no canvas taint) and forwards the resulting
// dataUrl to the offscreen ONNX runner.
// Two payload shapes from the content script:
//  { dataUrl, tileIndex }            — tile already composited in-page (blob:
//                                      image sites, CORS-clean hosts)
//  { imageUrl, sy, sh, tileIndex }   — tainting hosts: fetch the original here
//                                      (host_permissions bypasses CORS) and
//                                      crop the [sy, sy+sh] height fraction
async function handleDetectBubbles({ dataUrl: precomposed, imageUrl, sy, sh, tileIndex }) {
  const status = await comicDetectorStatus();
  if (status.det === 'missing') return {
    errorCode: 'MODEL_NOT_INSTALLED', boxes: [], tileIndex,
    error: 'Bubble detector model not installed — open Settings → General → Bubble Detector Model and click "Download model".',
  };
  let dataUrl = precomposed;
  if (!dataUrl) {
    const bitmap = await _getTileBitmap(imageUrl);
    const cropY = Math.round(sy * bitmap.height);
    const cropH = Math.max(1, Math.min(bitmap.height - cropY, Math.round(sh * bitmap.height)));
    const canvas = new OffscreenCanvas(bitmap.width, cropH);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, cropY, bitmap.width, cropH, 0, 0, bitmap.width, cropH);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload  = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to encode tile'));
      reader.readAsDataURL(blob);
    });
  }
  await ensureOffscreen();
  return runOffscreen({ type: 'DETECT_RUN', payload: { dataUrl, tileIndex } });
}

// Serialize every read/modify/write for a chapter, including migration and clear.
const chapterQueues = new Map();
function chapterTransaction(key, action) {
  const job = (chapterQueues.get(key) || Promise.resolve()).then(action);
  const tail = job.catch(() => {});
  chapterQueues.set(key, tail);
  tail.finally(() => { if (chapterQueues.get(key) === tail) chapterQueues.delete(key); });
  return job;
}
function validateMeta({ site, titleId, chapterId }) {
  if (![site, titleId, chapterId].every(v => typeof v === 'string' && v && v !== 'unknown' && v.length <= 200 && !v.includes(':'))) {
    throw new Error('Chapter identity is unavailable; reload the viewer before translating');
  }
}
// Data written before validation existed may contain records the current
// validator rejects. Throwing here would make the whole chapter unloadable and
// unsavable, so invalid records are moved to `quarantinedAnnotations` (kept,
// never rendered) instead. Returns true if `data` changed and should be persisted.
function migrateAnnotations(data) {
  let changed = false;
  if (!Array.isArray(data.annotations)) { data.annotations = []; changed = true; }
  const valid = [];
  for (const a of data.annotations) {
    try { WT_Annotations.validate(a); } catch {
      (data.quarantinedAnnotations ||= []).push(a);
      changed = true;
      continue;
    }
    if (!a.id || !a.language || !a.status) changed = true;
    a.id ||= crypto.randomUUID();
    a.language ||= 'vi';
    a.status ||= 'translated';
    valid.push(a);
  }
  data.annotations = valid;
  return changed;
}
async function handleSave(payload) {
  validateMeta(payload);
  const { site, titleId, chapterId, revision, annotations } = payload;
  if (!Array.isArray(annotations) || annotations.length > 10000) throw new Error('Invalid annotations');
  annotations.forEach(WT_Annotations.validate);
  const key = storageKey(site, titleId, chapterId);
  return chapterTransaction(key, async () => {
    const existing = await getLocal(key) || { site, titleId, chapterId, revision: 0, annotations: [] };
    migrateAnnotations(existing);
    if (revision != null && revision !== (existing.revision || 0)) throw new Error('Chapter was cleared in another tab; reload before saving');
    for (const incoming of annotations) {
      // Match old clients before assigning a stable ID, preserving existing data.
      let idx = existing.annotations.findIndex(a => incoming.id ? a.id === incoming.id :
        a.imageHash === incoming.imageHash && (a.language || 'vi') === (incoming.language || 'vi') &&
        ['x', 'y', 'w', 'h'].every(k => a.bbox[k] === incoming.bbox[k]));
      const item = { ...incoming, id: incoming.id || existing.annotations[idx]?.id || crypto.randomUUID(), language: incoming.language || 'vi', status: incoming.status || 'translated' };
      if (idx >= 0) existing.annotations[idx] = item;
      else existing.annotations.push(item);
    }
    await chrome.storage.local.set({ [key]: existing });
    return { ok: true, revision: existing.revision || 0 };
  });
}
async function handleLoad(payload) {
  validateMeta(payload);
  const { site, titleId, chapterId, language } = payload;
  const key = storageKey(site, titleId, chapterId);
  return chapterTransaction(key, async () => {
    const data = await getLocal(key);
    if (!data) return { ok: true, revision: 0, annotations: [] };
    if (migrateAnnotations(data)) await chrome.storage.local.set({ [key]: data });
    return { ok: true, revision: data.revision || 0, annotations: data.annotations.filter(a => !language || a.language === language) };
  });
}
async function handleDelete(payload) {
  validateMeta(payload);
  const key = storageKey(payload.site, payload.titleId, payload.chapterId);
  return chapterTransaction(key, async () => {
    const data = await getLocal(key);
    if (!data) return { ok: true, removed: 0 };
    if (payload.revision != null && payload.revision !== (data.revision || 0)) throw new Error('Chapter changed; reload before deleting');
    migrateAnnotations(data); // annKey() needs a valid bbox on every record
    const before = data.annotations.length;
    data.annotations = data.annotations.filter(a => annKey(a) !== payload.annKey);
    await chrome.storage.local.set({ [key]: data });
    return { ok: true, removed: before - data.annotations.length };
  });
}
async function handleClear(payload) {
  validateMeta(payload);
  const { site, titleId, chapterId } = payload;
  const key = storageKey(site, titleId, chapterId);
  return chapterTransaction(key, async () => {
    const previous = await getLocal(key);
    const revision = (previous?.revision || 0) + 1;
    await chrome.storage.local.set({ [key]: { site, titleId, chapterId, revision, annotations: [] } });
    return { ok: true, revision };
  });
}
async function handleExport({ site, titleId }) {
  const all = await chrome.storage.local.get(null);
  const chapters = Object.entries(all).filter(([key]) => key.startsWith(`wt:${site}:${titleId}:`)).map(([, value]) => value);
  return { ok: true, exportData: { schemaVersion: 1, site, titleId, chapters } };
}
async function handleImport({ jsonString }) {
  if (typeof jsonString !== 'string' || jsonString.length > 10 * 1024 * 1024) throw new Error('Import must be a JSON file smaller than 10 MB');
  const data = JSON.parse(jsonString);
  if (data.schemaVersion !== 1 || !Array.isArray(data.chapters) || data.chapters.length > 1000) throw new Error('Unsupported backup format');
  // Validate the entire file before performing any writes.
  let total = 0;
  for (const chapter of data.chapters) {
    validateMeta(chapter);
    if (chapter.site !== data.site || chapter.titleId !== data.titleId || !Array.isArray(chapter.annotations)) throw new Error('Invalid backup chapter');
    total += chapter.annotations.length;
    if (total > 10000) throw new Error('Backup contains too many annotations');
    chapter.annotations.forEach(WT_Annotations.validate);
  }
  for (const chapter of data.chapters) await handleSave({ ...chapter, revision: undefined });
  return { ok: true, imported: total };
}

// Provider requests originate in the extension, never the host website.
async function handleLlmRequest({ provider, operation, prompt, base64Data, mimeType }) {
  if (!['text', 'vision'].includes(operation) || typeof prompt !== 'string' || prompt.length > 100000) throw new Error('Invalid LLM request');
  const s = await chrome.storage.local.get(['wt:byok-provider', 'wt:byok-model', 'wt:byok-key', 'wt:translate-provider']);
  if (s['wt:translate-provider'] !== 'byok' || provider !== s['wt:byok-provider'] || !s['wt:byok-key'] || !s['wt:byok-model']) throw new Error('BYOK provider is not configured');
  const adapter = getLlmAdapter(provider);
  if (!adapter) throw new Error('Unknown LLM provider');
  const origins = { openai: 'https://api.openai.com/*', anthropic: 'https://api.anthropic.com/*', gemini: 'https://generativelanguage.googleapis.com/*' };
  if (!await chrome.permissions.contains({ origins: [origins[provider]] })) throw new Error('Allow provider access in Settings first');
  let text;
  if (operation === 'vision') {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) || typeof base64Data !== 'string' || base64Data.length > 8 * 1024 * 1024) throw new Error('Invalid vision image');
    text = await adapter.callVisionApi(s['wt:byok-key'], s['wt:byok-model'], base64Data, mimeType, prompt);
  } else text = await adapter.callApi(s['wt:byok-key'], s['wt:byok-model'], prompt);
  if (!text?.trim()) throw new Error('Provider returned no translation');
  return { ok: true, text };
}
async function handleGoogleTranslate({ text, targetLang }) {
  if (typeof text !== 'string' || !text.trim() || text.length > 10000 || !['vi', 'en'].includes(targetLang)) throw new Error('Invalid translation request');
  const res = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${targetLang}&dt=t&q=${encodeURIComponent(text)}`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Google Translate HTTP ${res.status}`);
  const data = await res.json();
  const translated = data?.[0]?.map(part => part[0]).join('');
  if (!translated?.trim()) throw new Error('Google returned no translation');
  return { ok: true, text: translated };
}

// ── OCR ───────────────────────────────────────────────────────────────────────
// Three providers: 'tesseract' (offline, offscreen doc),
// 'paddleocr' (self-hosted HTTP server, see server/paddleocr/) and
// 'paddleocr-local' (PP-OCR ONNX in the offscreen doc, see offscreen/paddle-runner.js).
// If the content script couldn't crop (tainted canvas), imageUrl + bbox are sent
// instead of dataUrl; the service worker fetches + crops here using OffscreenCanvas.

const OCR_PROVIDER_KEY  = 'wt:ocr-provider';
const PADDLE_URL_KEY    = 'wt:paddleocr-url';

// Mirrors popup/settings.js — keep in sync. Used when the stored URL is ''.
const DEFAULT_PADDLE_URL = 'http://127.0.0.1:8868';

// ── OCR confidence stats (per-provider, local-only) ────────────────────────────
// Tracks call count + running average confidence per provider so Settings can
// show "which engine reports higher confidence on this device" — self-reported
// certainty from each engine, NOT a verified accuracy measurement (there's no
// ground truth here to compare against). Stored under one flat key rather than
// per-chapter like annotations, since this is a device-wide rollup, not
// per-title data.
const OCR_STATS_KEY = 'wt:ocr-stats';

// Serializes read-modify-write cycles against storage.local so concurrent OCR
// completions (e.g. several auto-detect jobs finishing close together) can't
// lose an update to each other — same rationale as offscreen/paddle-runner.js's
// self._ortJobQueue.
let _statsQueue = Promise.resolve();

function resetOcrStats() {
  const job = _statsQueue.then(() => chrome.storage.local.set({ [OCR_STATS_KEY]: {} }));
  _statsQueue = job.catch(() => {});
  return job;
}
function resetBatchStats() {
  const job = _batchStatsQueue.then(() => chrome.storage.local.set({ [BATCH_RUN_STATS_KEY]: {} }));
  _batchStatsQueue = job.catch(() => {});
  return job;
}

function recordOcrStat(provider, confidence) {
  if (!provider) return;
  const job = _statsQueue.then(async () => {
    const stored = await chrome.storage.local.get({ [OCR_STATS_KEY]: {} });
    const stats = stored[OCR_STATS_KEY];
    const s = stats[provider] || { count: 0, confCount: 0, confSum: 0 };
    s.count++;
    if (typeof confidence === 'number') {
      s.confCount++;
      s.confSum += confidence;
    }
    stats[provider] = s;
    await chrome.storage.local.set({ [OCR_STATS_KEY]: stats });
  });
  _statsQueue = job.catch(() => {}); // keep queue alive after a failed write
  return job;
}

// ── "Pre-translate whole chapter" run stats ─────────────────────────────
// Rolling aggregate (not a per-run log — same rationale as OCR_STATS_KEY
// above: bounded storage forever, device-wide rollup) of how long a batch
// run took and how much it covered, so Settings can show an average
// duration / duration-per-bubble / duration-per-panel across every run
// instead of the user having to eyeball one overlay timer at a time.
const BATCH_RUN_STATS_KEY = 'wt:batch-run-stats';
let _batchStatsQueue = Promise.resolve();

function recordBatchRunStat({ durationMs, imageCount, bubbleCount, cancelled } = {}) {
  const job = _batchStatsQueue.then(async () => {
    const stored = await chrome.storage.local.get({ [BATCH_RUN_STATS_KEY]: {} });
    const s = stored[BATCH_RUN_STATS_KEY];
    if (cancelled) s.cancelledCount = (s.cancelledCount || 0) + 1;
    else            s.count          = (s.count || 0) + 1;
    s.durationSumMs = (s.durationSumMs || 0) + (durationMs   || 0);
    s.imageSum      = (s.imageSum      || 0) + (imageCount   || 0);
    s.bubbleSum     = (s.bubbleSum     || 0) + (bubbleCount  || 0);
    await chrome.storage.local.set({ [BATCH_RUN_STATS_KEY]: s });
  });
  _batchStatsQueue = job.catch(() => {}); // keep queue alive after a failed write
  return job;
}

// Reverses a recordOcrStat() call for an ONNX auto-detect job that bundle.js's
// quality gate (bundle.js's runOcr, job.source === 'onnx-detect') discarded
// as a false positive/garbage OCR *after* handleOcr had already recorded it
// (recordOcrStat runs at the single OCR_REGION choke point, before the
// content script ever sees the result to gate it). Without this, every
// detector false-positive/SFX/garbage crop that gets silently dropped from
// the visible job list still permanently drags down the Settings confidence
// average — queued on the same _statsQueue so it can't race recordOcrStat.
function discardOcrStat(provider, confidence) {
  if (!provider) return Promise.resolve();
  const job = _statsQueue.then(async () => {
    const stored = await chrome.storage.local.get({ [OCR_STATS_KEY]: {} });
    const stats = stored[OCR_STATS_KEY];
    const s = stats[provider];
    if (!s) return; // nothing to reverse
    s.count = Math.max(0, s.count - 1);
    if (typeof confidence === 'number') {
      s.confCount = Math.max(0, s.confCount - 1);
      s.confSum -= confidence;
    }
    stats[provider] = s;
    await chrome.storage.local.set({ [OCR_STATS_KEY]: stats });
  });
  _statsQueue = job.catch(() => {});
  return job;
}

// ── OCR crop refinement: text-cluster detection within the inset crop ──────
// The percentage-inset fix (bundle.js's OCR_CROP_INSET_PCT) assumes bubble
// margin is roughly evenly distributed around the text, which isn't true for
// lopsided/asymmetric bubble shapes — inset alone can still leave noise on
// one side while clipping text on the other. This is a second, more precise
// pass: within the already-inset crop, find the actual dark-pixel text
// cluster and re-crop tightly to that instead.
//
// Runs here (not the content script) because handleOcr is the one place
// every OCR request funnels through no matter its origin — same-origin
// direct crop, cross-origin background-fetched crop (fetchAndCrop above), or
// a stitched multi-panel crop (handleOcrStitch calls back into handleOcr) —
// so this is the only point guaranteed to have decodable pixels for ALL of
// them. The content script never sees pixels for the common CDN
// cross-origin-tainted-canvas case, since cropping already happens over here.
//
// Black-text-on-light-background only (task scope) — colored/non-black text
// won't cross the dark/light split Otsu's method finds (see _otsuThreshold),
// finds no dark-pixel cluster, and falls straight through to the inset-only
// crop below (never blocks OCR).

const OCR_TEXT_DILATE_PX              = 2;    // merges individual character strokes into connected line blocks; same separable-dilation algorithm as bundle.js's dilateMask (duplicated here — content script and service worker are separate execution contexts in this codebase, nothing to import between them)
const OCR_TEXT_MERGE_DISTANCE_PX      = 14;   // gap (px) within which two SMALL text blocks are merged into the cluster; needs tuning against real multi-line bubbles. Large blocks ignore this entirely — see OCR_TEXT_MERGE_SIZE_RATIO
const OCR_TEXT_MERGE_SIZE_RATIO       = 0.45; // a block whose own bbox area is >= this fraction of the largest block found in the crop is always merged in, regardless of gap distance — fixes irregular line spacing (e.g. a bubble narrowing near its tail) dropping a real, full-size text line just because it sits farther from the rest than OCR_TEXT_MERGE_DISTANCE_PX allows. Only blocks BELOW this ratio still go through the distance check. Needs tuning alongside OCR_TEXT_MERGE_DISTANCE_PX — too low and real noise blobs start qualifying as "large enough"; too high and irregular-spacing lines stop qualifying
// Bubble borders (oval outline rings, spiky borders) appear as thin curved arcs
// in the OCR crop. After dilation they have a large bbox but very few filled
// pixels relative to that bbox — much lower fill-density than a text glyph.
// Blobs below this density fraction (pixelCount / bboxArea) are pre-filtered
// before the size-ratio / distance merge pass, so they can't be pulled in as
// "large blocks" even when their bbox area meets OCR_TEXT_MERGE_SIZE_RATIO.
const OCR_TEXT_MIN_BLOB_DENSITY       = 0.15; // needs tuning against real screenshots of various bubble border styles
// A short run of characters that shares most of its vertical extent with an
// already-included block is almost certainly on the SAME line of dialogue
// (e.g. a Latin acronym/loanword like "UDT" immediately preceding a Hangul
// clause) — regardless of how many px of horizontal word-gap separate them,
// which OCR_TEXT_MERGE_DISTANCE_PX alone can't account for (a normal
// interword space can easily exceed 14px next to a large or upscaled crop).
// Bubble-border arcs and adjacent-panel bleed are already excluded upstream
// by the density pre-filter and, in the ordinary case, sit at a different
// vertical position (a different line/row) than the main text — so this
// check is layered on top of, not instead of, the existing size/distance
// rules, not a loosening of them.
const OCR_TEXT_SAME_LINE_OVERLAP_RATIO = 0.5; // needs tuning against real screenshots
const OCR_TEXT_MIN_CLUSTER_W_PX       = 10;   // px — reject a merged cluster narrower than this as noise, not text
const OCR_TEXT_MIN_CLUSTER_H_PX       = 8;    // px — reject a merged cluster shorter than this as noise, not text
const OCR_TEXT_MIN_CLUSTER_AREA_RATIO = 0.02; // merged cluster bbox area / full crop area — reject specks too small relative to the crop to plausibly be the dialogue
const OCR_TEXT_CLUSTER_PADDING_FRAC   = 0.15; // padding added around the merged cluster (fraction of its own w/h) so glyph descenders/ascenders/anti-aliasing aren't clipped right at the ink edge

/**
 * Otsu's method: finds the luminance threshold that best splits `luminances`
 * (one 0-255 value per pixel) into two classes — text vs. background —
 * minimizing intra-class variance (equivalently, maximizing between-class
 * variance). Replaces a single fixed tuned constant (the old
 * OCR_TEXT_DARK_THRESHOLD) with a value computed fresh from THIS crop's own
 * histogram, so contrast/lighting differences between crops don't need one
 * constant to fit all of them. Straightforward implementation — doesn't
 * special-case degenerate (near-uniform, no real bimodal split) histograms
 * beyond what the algorithm does naturally, consistent with the rest of this
 * pipeline's "coarse, tune via real screenshots" approach.
 */
function _otsuThreshold(luminances) {
  const histogram = new Array(256).fill(0);
  for (let i = 0; i < luminances.length; i++) {
    histogram[Math.min(255, Math.max(0, Math.round(luminances[i])))]++;
  }

  const total = luminances.length;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * histogram[t];

  let sumBackground = 0, weightBackground = 0, maxBetweenVariance = -Infinity, threshold = 128;
  for (let t = 0; t < 256; t++) {
    weightBackground += histogram[t];
    if (weightBackground === 0) continue;
    const weightForeground = total - weightBackground;
    if (weightForeground === 0) break;

    sumBackground += t * histogram[t];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sumAll - sumBackground) / weightForeground;

    const betweenVariance = weightBackground * weightForeground * (meanBackground - meanForeground) ** 2;
    if (betweenVariance > maxBetweenVariance) { maxBetweenVariance = betweenVariance; threshold = t; }
  }
  return threshold;
}

/** Same separable square dilation as bundle.js's dilateMask — see OCR_TEXT_DILATE_PX above for why it's duplicated rather than imported. */
function _dilateMask(mask, w, h, radius) {
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let on = 0;
      for (let dx = -radius; dx <= radius && !on; dx++) {
        const nx = x + dx;
        if (nx >= 0 && nx < w && mask[y * w + nx]) on = 1;
      }
      tmp[y * w + x] = on;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let on = 0;
      for (let dy = -radius; dy <= radius && !on; dy++) {
        const ny = y + dy;
        if (ny >= 0 && ny < h && tmp[ny * w + x]) on = 1;
      }
      out[y * w + x] = on;
    }
  }
  return out;
}

/** Labels every 4-connected component of `mask` (a binary Uint8Array over a w x h grid). Returns [{minX,minY,maxX,maxY,pixelCount}, ...] — one entry per distinct dark-pixel blob (e.g. one word/line fragment before merging). */
function _labelConnectedComponents(mask, w, h) {
  const visited = new Uint8Array(w * h);
  const components = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    visited[start] = 1;
    const stack = [start];
    let minX = start % w, maxX = minX, minY = (start / w) | 0, maxY = minY, pixelCount = 0;
    while (stack.length) {
      const idx = stack.pop();
      const x = idx % w, y = (idx / w) | 0;
      pixelCount++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0     && mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; stack.push(idx - 1); }
      if (x < w - 1 && mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; stack.push(idx + 1); }
      if (y > 0     && mask[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; stack.push(idx - w); }
      if (y < h - 1 && mask[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; stack.push(idx + w); }
    }
    components.push({ minX, minY, maxX, maxY, pixelCount });
  }
  return components;
}

/** Gap (px) between two component bboxes along whichever axis actually separates them — 0 if they overlap/touch. */
function _componentGap(a, b) {
  const dx = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX) - 1);
  const dy = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY) - 1);
  return Math.max(dx, dy);
}

/** Fraction of the SHORTER block's height that the two blocks' Y-ranges overlap — 0 if they don't overlap at all. */
function _verticalOverlapRatio(a, b) {
  const overlap = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) + 1;
  if (overlap <= 0) return 0;
  const shorterHeight = Math.min(a.maxY - a.minY + 1, b.maxY - b.minY + 1);
  return overlap / shorterHeight;
}

/**
 * Decides which raw text-block components belong in the final merged
 * dialogue bbox, and returns that single merged bbox (or null if `components`
 * is empty). Pure distance-based merging drops real text lines that sit an
 * irregular distance from the rest of the dialogue — e.g. a bubble that
 * narrows near its tail, widening the gap before its last line — because a
 * real, full-size text line sitting far away looks identical to a small,
 * genuinely-noise blob sitting far away.
 *
 * Fix: a block whose own bbox area is >= `sizeRatioThreshold` of the largest
 * block found in this crop is ALWAYS included, no matter how far it sits
 * from the rest (it's plausibly a real text line, not noise). Only blocks
 * below that ratio still go through the gap-distance check — a stray
 * punctuation mark or partial character close to the cluster likely belongs
 * to it; one far away is more likely noise. Distance-qualified inclusion is
 * iterated to a fixed point, since including one small block can bring
 * another, farther small block within range of the (now bigger) cluster.
 *
 * A block below the size ratio ALSO qualifies if it shares most of its
 * vertical extent with an already-included block (same text line), even
 * beyond the gap-distance threshold — e.g. a short Latin acronym/loanword
 * immediately preceding a much longer Hangul clause, where the interword gap
 * alone can exceed `mergeDistancePx`. See OCR_TEXT_SAME_LINE_OVERLAP_RATIO.
 *
 * `decisions` (returned for [OcrCropRefine] logging/tuning) records every
 * candidate block's area ratio, gap-to-cluster, and why it was in/excluded.
 */
function _mergeNearbyComponents(components, mergeDistancePx, sizeRatioThreshold) {
  const blocks = components.map(c => ({
    ...c,
    area: (c.maxX - c.minX + 1) * (c.maxY - c.minY + 1),
  }));
  const maxBlockArea = Math.max(...blocks.map(b => b.area));

  const included = [];
  const decisions = [];

  // Pass 1: large-enough blocks are in unconditionally (the single biggest
  // block always qualifies against itself, so `included` is never empty here).
  // Pre-filter: skip thin arc-shaped blobs (bubble border segments) whose fill
  // density (pixelCount / bboxArea) is too low to be a text glyph. These can
  // have a large bbox but very few actual dark pixels, unlike real characters.
  for (const b of blocks) {
    const density = b.pixelCount / b.area;
    if (density < OCR_TEXT_MIN_BLOB_DENSITY) {
      decisions.push({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY, areaRatio: +(b.area / maxBlockArea).toFixed(3), gap: 0, density: +density.toFixed(3), includedBy: null, included: false });
      continue;
    }
    const areaRatio = b.area / maxBlockArea;
    if (areaRatio >= sizeRatioThreshold) {
      included.push(b);
      decisions.push({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY, areaRatio: +areaRatio.toFixed(3), density: +density.toFixed(3), gap: 0, includedBy: 'size', included: true });
    }
  }

  // Pass 2: remaining (small) blocks — include if within gap distance of an
  // already-included block, OR if it shares most of its vertical extent with
  // one (same text line — see OCR_TEXT_SAME_LINE_OVERLAP_RATIO above; a short
  // Latin acronym/loanword preceding a much longer Hangul clause on the same
  // line can easily exceed the absolute px gap threshold otherwise). Iterated
  // since one merge can pull another small block into range/line.
  const remaining = blocks.filter(b => !included.includes(b));
  let changed = true;
  while (changed) {
    changed = false;
    for (const b of remaining) {
      if (included.includes(b)) continue;
      const gap = Math.min(...included.map(o => _componentGap(b, o)));
      const sameLine = included.some(o => _verticalOverlapRatio(b, o) >= OCR_TEXT_SAME_LINE_OVERLAP_RATIO);
      if (gap <= mergeDistancePx || sameLine) {
        included.push(b);
        decisions.push({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY, areaRatio: +(b.area / maxBlockArea).toFixed(3), density: +(b.pixelCount / b.area).toFixed(3), gap, includedBy: sameLine && gap > mergeDistancePx ? 'same-line' : 'distance', included: true });
        changed = true;
      }
    }
  }

  // Whatever's left never qualified by either rule — noise.
  for (const b of remaining) {
    if (included.includes(b)) continue;
    const gap = Math.min(...included.map(o => _componentGap(b, o)));
    decisions.push({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY, areaRatio: +(b.area / maxBlockArea).toFixed(3), density: +(b.pixelCount / b.area).toFixed(3), gap, includedBy: null, included: false });
  }

  if (!included.length) return { merged: null, decisions };

  const merged = included.reduce((acc, b) => ({
    minX: Math.min(acc.minX, b.minX), minY: Math.min(acc.minY, b.minY),
    maxX: Math.max(acc.maxX, b.maxX), maxY: Math.max(acc.maxY, b.maxY),
    pixelCount: acc.pixelCount + b.pixelCount,
  }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, pixelCount: 0 });

  return { merged, decisions };
}

/**
 * Attempts a tighter, text-cluster-based re-crop of `dataUrl` (already the
 * percentage-inset crop from bundle.js's OCR_CROP_INSET_PCT step). Never
 * throws and never blocks OCR — on any failure or "nothing found" case, it
 * returns the ORIGINAL dataUrl unchanged with source: 'inset-fallback' (see
 * requirement #4 in the task this implements). source: 'text-cluster' means
 * the tighter crop was used instead.
 */
async function refineOcrCropToTextCluster(dataUrl) {
  if (!dataUrl) return { dataUrl, source: 'inset-fallback', reason: 'no-input' };

  try {
    const res    = await fetch(dataUrl);
    const blob   = await res.blob();
    const bitmap = await createImageBitmap(blob);
    const w = bitmap.width, h = bitmap.height;

    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, w, h);

    const luminances = new Float32Array(w * h);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      luminances[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    const otsuThreshold = _otsuThreshold(luminances);
    const mask = new Uint8Array(w * h);
    for (let p = 0; p < luminances.length; p++) {
      if (luminances[p] < otsuThreshold) mask[p] = 1;
    }

    const dilated    = _dilateMask(mask, w, h, OCR_TEXT_DILATE_PX);
    const components = _labelConnectedComponents(dilated, w, h);
    if (!components.length) {
      return { dataUrl, source: 'inset-fallback', reason: 'no-dark-pixels', otsuThreshold };
    }

    const { merged: best, decisions } = _mergeNearbyComponents(components, OCR_TEXT_MERGE_DISTANCE_PX, OCR_TEXT_MERGE_SIZE_RATIO);
    if (!best) {
      return { dataUrl, source: 'inset-fallback', reason: 'no-dark-pixels', decisions, otsuThreshold };
    }
    // Exactly one raw block contributing to the merge is a reasonable proxy
    // for "this is a single isolated line" (vs. several blocks merged
    // together, i.e. multi-line dialogue) — used to pick a tighter PSM for
    // Tesseract (see handleOcr -> tesseractRun). Not perfectly reliable (a
    // single line can still split into >1 raw block if dilation doesn't
    // bridge every character gap), just a best-effort signal.
    const isSingleLine = decisions.filter(d => d.included).length === 1;
    const bw = best.maxX - best.minX + 1, bh = best.maxY - best.minY + 1;
    const areaRatio = (bw * bh) / (w * h);

    if (bw < OCR_TEXT_MIN_CLUSTER_W_PX || bh < OCR_TEXT_MIN_CLUSTER_H_PX || areaRatio < OCR_TEXT_MIN_CLUSTER_AREA_RATIO) {
      return { dataUrl, source: 'inset-fallback', reason: 'cluster-too-small', bw, bh, areaRatio: +areaRatio.toFixed(3), decisions, otsuThreshold, isSingleLine };
    }

    const padX = Math.round(bw * OCR_TEXT_CLUSTER_PADDING_FRAC);
    const padY = Math.round(bh * OCR_TEXT_CLUSTER_PADDING_FRAC);
    const cropX = Math.max(0, best.minX - padX);
    const cropY = Math.max(0, best.minY - padY);
    const cropW = Math.min(w, best.maxX + 1 + padX) - cropX;
    const cropH = Math.min(h, best.maxY + 1 + padY) - cropY;

    const outCanvas = new OffscreenCanvas(cropW, cropH);
    const outCtx = outCanvas.getContext('2d');
    outCtx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
    const outBlob = await outCanvas.convertToBlob({ type: 'image/png' });
    const refinedDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload  = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to encode refined crop'));
      reader.readAsDataURL(outBlob);
    });

    return { dataUrl: refinedDataUrl, source: 'text-cluster', cropW, cropH, areaRatio: +areaRatio.toFixed(3), decisions, otsuThreshold, isSingleLine };
  } catch (e) {
    return { dataUrl, source: 'inset-fallback', reason: 'refine-error', error: e.message || String(e) };
  }
}

async function handleOcr({ dataUrl, imageUrl, bbox, refineCrop = true }) {
  const stored = await chrome.storage.local.get({
    [OCR_PROVIDER_KEY]:  'tesseract',
    [PADDLE_URL_KEY]:    '',
    'wt:paddleocr-token': '',
  });
  const provider = stored[OCR_PROVIDER_KEY];

  // Resolve dataUrl — crop here if content script was blocked by canvas taint
  let finalDataUrl = dataUrl;
  if (!finalDataUrl && imageUrl) {
    finalDataUrl = await fetchAndCrop(imageUrl, bbox);
  }

  // Second, more precise crop pass — tighten to the actual text-pixel
  // cluster within the inset crop above. Falls back to the inset crop
  // unchanged if nothing valid is found (see refineOcrCropToTextCluster).
  // Skipped entirely for a manual region (refineCrop false) — the content
  // script already sent the exact, un-inset user-drawn bbox for those, and
  // this step assumes a flood-fill bubble shape's margin, which doesn't
  // apply here (see bundle.js's runOcr for the source: 'auto' | 'manual' gate).
  // isSingleLine (see refineOcrCropToTextCluster) tells tesseractRun whether
  // to use a tighter PSM — stays false for manual regions (no refinement
  // ever ran) and for any refinement fallback case (nothing to base it on),
  // matching PSM.SINGLE_BLOCK as the safe default per task scope.
  let isSingleLine = false;
  if (refineCrop) {
    const { dataUrl: _refinedDataUrl, ...refineDebug } = await refineOcrCropToTextCluster(finalDataUrl);
    console.log('[OcrCropRefine]', refineDebug);
    finalDataUrl = _refinedDataUrl;
    isSingleLine = refineDebug.isSingleLine === true;
  } else {
    console.log('[OcrCropRefine]', { source: 'manual-skip' });
  }

  let result;
  if (provider === 'paddleocr') {
    const endpoint = (stored[PADDLE_URL_KEY] || DEFAULT_PADDLE_URL).replace(/\/+$/, '');
    result = await paddleOcrRun(finalDataUrl, endpoint, stored['wt:paddleocr-token']);
  } else if (provider === 'paddleocr-local') {
    result = await paddleLocalRun(finalDataUrl);
  } else {
    // Tesseract — primary (and default) offline OCR engine.
    const tessResult = await tesseractRun(finalDataUrl, isSingleLine);
    const tessText   = cleanKoreanOcrText(tessResult.text || '') || tessResult.text || '';
    result = { ...tessResult, text: tessText, provider: 'tesseract' };
  }

  // Single choke point for every OCR result regardless of provider/branch —
  // see recordOcrStat() for why this lives here instead of in bundle.js.
  // Awaited (not fire-and-forget) so the write finishes before this async
  // function itself resolves — an MV3 service worker can be torn down once
  // nothing is tracking it as busy, and an un-awaited storage write here
  // would race that teardown and could silently lose the update.
  if (result?.ok !== false) {
    await recordOcrStat(result.provider || provider, typeof result?.confidence === 'number' ? result.confidence : null);
  }
  return { ...result, dataUrl: finalDataUrl };
}

// Strip non-Korean noise from OCR output while preserving valid Korean text
// and common punctuation. Applied post-OCR to remove garbage characters from
// bubble tails or adjacent panel content bleeding into the crop region.
//
// Latin letters (A-Za-z) and digits (0-9) are kept, NOT stripped: Korean
// webtoon dialogue routinely mixes them in — acronyms/loanwords like "UDT",
// "SNS", counts like "30000" — and this is the same content the eng model was
// added alongside kor to read (see offscreen/ocr.js). An earlier Hangul-only
// whitelist here silently deleted them again after OCR, so e.g. "UDT에서 …"
// came back as "에서 …". The remaining filter still scrubs the CJK/symbol
// junk (adjacent-panel bleed, bubble-tail artefacts) that motivated it.
function cleanKoreanOcrText(text) {
  const cleaned = text
    .replace(/[^가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9\s.,!?…~‼！。、·『』「」\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned;
}

// ── Multi-image stitch OCR ───────────────────────────────────────────────────────

async function handleOcrStitch({ clips, refineCrop = true }) {
  // Fetch and crop each clip, normalize to same display scale, stitch vertically, OCR
  const items = await Promise.all(clips.map(async ({ imageUrl, bbox, dispW }) => {
    const res  = await _fetchImage(imageUrl);
    const blob = await res.blob();
    const bm   = await createImageBitmap(blob);
    const sx = (bbox.x / 100) * bm.width;
    const sy = (bbox.y / 100) * bm.height;
    const sw = Math.max(1, (bbox.w / 100) * bm.width);
    const sh = Math.max(1, (bbox.h / 100) * bm.height);
    // dispW: display-pixel width of clip (used for scale normalization)
    return { bm, sx, sy, sw, sh, dispW: dispW || sw };
  }));

  // All clips rendered at TARGET_W pixels wide so text from each panel is same scale
  const maxDispW = Math.max(...items.map(i => i.dispW));
  const TARGET_W = Math.max(600, Math.round(maxDispW * (maxDispW < 600 ? Math.min(3, 600 / maxDispW) : 1)));

  const rows = items.map(({ bm, sx, sy, sw, sh, dispW }) => {
    const scale = TARGET_W / dispW;
    const dispH = sh * (dispW / sw);        // display-pixel height of this clip
    return { bm, sx, sy, sw, sh, dw: TARGET_W, dh: Math.round(dispH * scale) };
  });

  const totalH = rows.reduce((s, r) => s + r.dh, 0);
  const canvas = new OffscreenCanvas(TARGET_W, totalH);
  const ctx    = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  let dy = 0;
  for (const { bm, sx, sy, sw, sh, dw, dh } of rows) {
    ctx.drawImage(bm, sx, sy, sw, sh, 0, dy, dw, dh);
    bm.close();
    dy += dh;
  }

  const blob    = await canvas.convertToBlob({ type: 'image/png' });
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to encode stitched image'));
    reader.readAsDataURL(blob);
  });

  return handleOcr({ dataUrl, imageUrl: null, bbox: { x: 0, y: 0, w: 100, h: 100 }, refineCrop });
}

// ── OCR Detect: full-image block detection for auto-indicators ────────────────

// ── PaddleOCR (self-hosted HTTP server, see server/paddleocr/) ────────────────

// No cleanKoreanOcrText() here — that filter exists to scrub Tesseract garbage
// and would strip digits/Latin from otherwise-good output.
async function paddleOcrRun(dataUrl, endpoint, token = '') {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid OCR server URL');
  if (!await chrome.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] })) throw new Error('Allow access to this server in Settings first');
  let res;
  try {
    res = await fetch(`${endpoint}/ocr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ image: dataUrl }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (_) {
    return { ok: false, error: `PaddleOCR server unreachable at ${endpoint} — is it running? (see server/paddleocr/README.md)` };
  }
  if (!res.ok) return { ok: false, error: `PaddleOCR server HTTP ${res.status}` };
  let json;
  try {
    json = await res.json();
  } catch (_) {
    return { ok: false, error: 'PaddleOCR server returned invalid JSON' };
  }
  if (!json.ok) return { ok: false, error: `PaddleOCR: ${json.error || 'unknown error'}` };
  const text = (json.text || '').replace(/\s+/g, ' ').trim();
  // Server reports confidence on the 0-100 scale (see bundle.js's confNorm).
  const confidence = typeof json.confidence === 'number' ? json.confidence : null;
  return { ok: true, text, confidence, provider: 'paddleocr' };
}

// ── Tesseract (offscreen document) ────────────────────────────────────────────

let offscreenReady = null;

function ensureOffscreen() {
  if (!offscreenReady) {
    offscreenReady = (async () => {
      if (await chrome.offscreen.hasDocument()) return;
      await chrome.offscreen.createDocument({
        url: 'offscreen/ocr.html', reasons: ['WORKERS'],
        justification: 'Run on-device OCR and text detection in WASM workers',
      });
    })().finally(() => { offscreenReady = null; });
  }
  return offscreenReady;
}

// The offscreen document runs one job at a time per engine: Tesseract has its
// own queue (ocr.js) and every ONNX job (bubble detection + in-browser
// PaddleOCR) shares self._ortJobQueue. If several requests were sent at once,
// each one's timeout would include time spent waiting behind the others, so a
// busy batch could hit the timeout with nothing actually hung — and the
// timeout closes the whole document, failing every in-flight job. Dispatching
// one message per engine from here means the timer measures only that job.
const _offscreenLanes = new Map(); // lane -> tail promise
function offscreenLane(message) {
  return message.type === 'OCR_RUN' ? 'tesseract' : 'onnx';
}
function runOffscreen(message) {
  const lane = offscreenLane(message);
  const job = (_offscreenLanes.get(lane) || Promise.resolve()).then(() => dispatchOffscreen(message));
  const tail = job.catch(() => {});
  _offscreenLanes.set(lane, tail);
  tail.finally(() => { if (_offscreenLanes.get(lane) === tail) _offscreenLanes.delete(lane); });
  return job;
}

async function dispatchOffscreen(message) {
  await ensureOffscreen();
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => {
        timer = setTimeout(async () => {
          try { await chrome.offscreen.closeDocument(); } catch { /* already closed */ }
          offscreenReady = null;
          reject(new Error('Inference timed out; the engine was reset. Retry the region.'));
        }, 120000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function tesseractRun(dataUrl, isSingleLine = false) {
  if (!chrome.offscreen?.createDocument) {
    return { ok: false, error: 'Offscreen API unavailable — reload extension (Chrome 109+)' };
  }
  await ensureOffscreen();
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await runOffscreen({ type: 'OCR_RUN', payload: { dataUrl, isSingleLine } });
      if (res) return res;
      lastErr = new Error('OCR worker did not respond');
    } catch (err) {
      if (/timed out/i.test(err.message || '')) throw err;
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
  }
  throw lastErr || new Error('OCR worker did not respond');
}

// ── PaddleOCR in-browser (offscreen document, see offscreen/paddle-runner.js) ─

async function paddleLocalRun(dataUrl) {
  if (!chrome.offscreen?.createDocument) {
    return { ok: false, error: 'Offscreen API unavailable — reload extension (Chrome 109+)' };
  }
  await ensureOffscreen();
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await runOffscreen({ type: 'PADDLE_OCR_RUN', payload: { dataUrl } });
      if (res) return res;
      lastErr = new Error('PaddleOCR worker did not respond');
    } catch (err) {
      if (/timed out/i.test(err.message || '')) throw err;
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
  }
  throw lastErr || new Error('PaddleOCR worker did not respond');
}

// ── PaddleOCR in-browser model download (Cache Storage API) ───────────────────
// The packaged extension does NOT ship the ~15 MB det+rec ONNX files (they're
// gitignored — see extension/models/README.md) because most users won't pick
// this engine, and a Chrome-Web-Store-installed extension can't have files
// written into its own package after install anyway. Instead, models are
// fetched at runtime (from a GitHub Release of this repo) into the Cache
// Storage API here in the service worker — a plain data fetch, which Web
// Store policy explicitly allows (unlike fetching executable code).
//
// Cache Storage is same-origin (chrome-extension://<id>) regardless of which
// extension context calls caches.open(), so offscreen/paddle-runner.js reads
// the exact same cache when it builds the ONNX sessions — no message-passing
// needed between this download step and actual OCR use.
// URLs, cache names and pinned digests: see shared/model-manifest.js.
const PADDLE_CACHE_NAME  = WT_MODELS.paddleDet.cacheName;
const PADDLE_MODEL_FILES = { det: WT_MODELS.paddleDet, rec: WT_MODELS.paddleRec };

function broadcastPaddleModelsEvent(payload) {
  chrome.runtime.sendMessage({ type: 'PADDLE_MODELS_EVENT', payload }, () => void chrome.runtime.lastError);
}

async function paddleModelsStatus() {
  const cache = await caches.open(PADDLE_CACHE_NAME);
  const status = { ok: true, downloading: _paddleDownloadInFlight };
  for (const [key, file] of Object.entries(PADDLE_MODEL_FILES)) {
    status[key] = (await matchPinnedModel(cache, file)) ? 'cached' : 'missing';
  }
  return status;
}

let _paddleDownloadInFlight = false;

// Rejects anything whose bytes don't hash to the digest pinned in
// shared/model-manifest.js, before it is ever written to Cache Storage.
async function verifiedModelResponse(response, expectedSha256) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 || '')) throw new Error('No pinned digest for this model');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength < 1024 || bytes.byteLength > 200 * 1024 * 1024) throw new Error('Invalid model download size');
  const contentType = response.headers.get('Content-Type') || '';
  if (/text\/|json|html/i.test(contentType)) throw new Error('Model download returned a document instead of ONNX data');
  const hex = await WT_sha256Hex(bytes);
  if (hex !== expectedSha256) throw new Error('Model download failed its integrity check (unexpected SHA-256); not installed');
  return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'X-WT-SHA256': hex } });
}

// A cache entry counts as installed only if it was stored with the pinned
// digest. Entries from an older build (or a different model) are deleted so
// the next download replaces them. The runners re-hash the bytes on load.
async function matchPinnedModel(cache, { url, sha256 }) {
  const cached = await cache.match(url);
  if (!cached) return undefined;
  if (cached.headers.get('X-WT-SHA256') === sha256) return cached;
  await cache.delete(url);
  return undefined;
}

async function paddleModelsDownload() {
  if (_paddleDownloadInFlight) return { ok: false, error: 'A download is already in progress.' };
  _paddleDownloadInFlight = true;
  try {
    const cache = await caches.open(PADDLE_CACHE_NAME);
    for (const [key, file] of Object.entries(PADDLE_MODEL_FILES)) {
      const { url, label, sha256 } = file;
      if (await matchPinnedModel(cache, file)) {
        broadcastPaddleModelsEvent({ stage: key, state: 'done', cached: true });
        continue;
      }
      broadcastPaddleModelsEvent({ stage: key, state: 'downloading' });
      let res;
      try {
        res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      } catch (err) {
        throw new Error(`Could not reach the ${label} model download (${err.message || err}) — check your connection.`);
      }
      if (!res.ok) throw new Error(`${label} model download failed: HTTP ${res.status}`);
      await cache.put(url, await verifiedModelResponse(res, sha256));
      broadcastPaddleModelsEvent({ stage: key, state: 'done' });
    }
    broadcastPaddleModelsEvent({ stage: 'all', state: 'done' });
    return { ok: true };
  } catch (err) {
    const error = err.message || String(err);
    broadcastPaddleModelsEvent({ stage: 'error', state: 'error', error });
    return { ok: false, error };
  } finally {
    _paddleDownloadInFlight = false;
  }
}

async function paddleModelsClear() {
  if (_paddleDownloadInFlight) return { ok: false, error: 'Wait for the model download to finish before removing it.' };
  const cache = await caches.open(PADDLE_CACHE_NAME);
  for (const { url } of Object.values(PADDLE_MODEL_FILES)) await cache.delete(url);
  if (await chrome.offscreen.hasDocument()) await chrome.runtime.sendMessage({ type: 'RESET_PADDLE' });
  return { ok: true };
}

// ── Bubble auto-detect model download (Cache Storage API) ─────────────────────
// Same rationale/mechanism as the PaddleOCR block above: comic-text-detector.onnx
// is gitignored (see extension/models/README.md) and a Web-Store install can't
// have it dropped into the package directory, so offscreen/ort-runner.js reads
// it from this same-origin Cache Storage entry instead of chrome.runtime.getURL.
const COMIC_DETECTOR_FILE       = WT_MODELS.comicDetector;
const COMIC_DETECTOR_CACHE_NAME = COMIC_DETECTOR_FILE.cacheName;

function broadcastComicDetectorEvent(payload) {
  chrome.runtime.sendMessage({ type: 'COMIC_DETECTOR_EVENT', payload }, () => void chrome.runtime.lastError);
}

function notifyDetectorAvailability(available) {
  const url = chrome.runtime.getManifest().content_scripts.flatMap(script => script.matches);
  chrome.tabs.query({ url }, tabs => {
    for (const tab of tabs) {
      if (tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'DETECTOR_MODEL_CHANGED', available }, () => void chrome.runtime.lastError);
    }
  });
}

let bundledDetectorPresence = null;
async function comicDetectorStatus() {
  const cache = await caches.open(COMIC_DETECTOR_CACHE_NAME);
  const cached = await matchPinnedModel(cache, COMIC_DETECTOR_FILE);
  let bundled = false;
  if (!cached) {
    // Packaged files are immutable until extension reload; probe the dev fallback once.
    bundledDetectorPresence ||= fetch(chrome.runtime.getURL('models/comic-text-detector.onnx')).then(response => {
      response.body?.cancel().catch(() => {});
      return response.ok;
    }).catch(() => false);
    bundled = await bundledDetectorPresence;
  }
  return { ok: true, downloading: _comicDetectorDownloadInFlight, det: cached ? 'cached' : bundled ? 'bundled' : 'missing' };
}

let _comicDetectorDownloadInFlight = false;

async function comicDetectorDownload() {
  if (_comicDetectorDownloadInFlight) return { ok: false, error: 'A download is already in progress.' };
  _comicDetectorDownloadInFlight = true;
  try {
    const { url, label, sha256 } = COMIC_DETECTOR_FILE;
    const cache = await caches.open(COMIC_DETECTOR_CACHE_NAME);
    if (await matchPinnedModel(cache, COMIC_DETECTOR_FILE)) {
      broadcastComicDetectorEvent({ stage: 'det', state: 'done', cached: true });
      broadcastComicDetectorEvent({ stage: 'all', state: 'done' });
      notifyDetectorAvailability(true);
      return { ok: true };
    }
    broadcastComicDetectorEvent({ stage: 'det', state: 'downloading' });
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(120000) });
    } catch (err) {
      throw new Error(`Could not reach the ${label} model download (${err.message || err}) — check your connection.`);
    }
    if (!res.ok) throw new Error(`${label} model download failed: HTTP ${res.status}`);
    await cache.put(url, await verifiedModelResponse(res, sha256));
    broadcastComicDetectorEvent({ stage: 'det', state: 'done' });
    broadcastComicDetectorEvent({ stage: 'all', state: 'done' });
    notifyDetectorAvailability(true);
    return { ok: true };
  } catch (err) {
    const error = err.message || String(err);
    broadcastComicDetectorEvent({ stage: 'error', state: 'error', error });
    return { ok: false, error };
  } finally {
    _comicDetectorDownloadInFlight = false;
  }
}

async function comicDetectorClear() {
  if (_comicDetectorDownloadInFlight) return { ok: false, error: 'Wait for the model download to finish before removing it.' };
  const cache = await caches.open(COMIC_DETECTOR_CACHE_NAME);
  await cache.delete(COMIC_DETECTOR_FILE.url);
  if (await chrome.offscreen.hasDocument()) await chrome.runtime.sendMessage({ type: 'RESET_DETECTOR' });
  notifyDetectorAvailability(false);
  return { ok: true };
}

// ── Image fetch + crop (service-worker side, full cross-origin access) ────────

async function fetchAndCrop(imageUrl, bbox) {
  const res    = await _fetchImage(imageUrl);
  const blob   = await res.blob();
  const bitmap = await createImageBitmap(blob);

  const sx = (bbox.x / 100) * bitmap.width;
  const sy = (bbox.y / 100) * bitmap.height;
  const sw = Math.max(1, (bbox.w / 100) * bitmap.width);
  const sh = Math.max(1, (bbox.h / 100) * bitmap.height);
  const scale = sw < 400 ? Math.min(3, 400 / sw) : 1;

  const canvas = new OffscreenCanvas(Math.round(sw * scale), Math.round(sh * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  const cropBlob = await canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to encode cropped image'));
    reader.readAsDataURL(cropBlob);
  });
}

/**
 * Fetches imageUrl (service-worker side, so no cross-origin canvas taint) and
 * crops it to `bbox` (% of natural image size) at 1:1 pixel scale — no OCR
 * upscaling, so the caller's pixel-space math (e.g. flood-fill detection)
 * still lines up with the returned image.
 */
async function fetchAndCropRaw(imageUrl, bbox) {
  const res    = await _fetchImage(imageUrl);
  const blob   = await res.blob();
  const bitmap = await createImageBitmap(blob);

  const sx = Math.round((bbox.x / 100) * bitmap.width);
  const sy = Math.round((bbox.y / 100) * bitmap.height);
  const sw = Math.max(1, Math.round((bbox.w / 100) * bitmap.width));
  const sh = Math.max(1, Math.round((bbox.h / 100) * bitmap.height));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close();

  const cropBlob = await canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to encode cropped image'));
    reader.readAsDataURL(cropBlob);
  });
}

async function handleCropImage({ imageUrl, bbox }) {
  const dataUrl = await fetchAndCropRaw(imageUrl, bbox);
  return { ok: true, dataUrl };
}

// ── extension on/off badge ────────────────────────────────────────────────────
// `wt:enabled` (default true) is the global switch toggled from the popup.
// Reflect it on the toolbar icon so the state is visible without opening the popup.

const ENABLED_KEY = 'wt:enabled';

async function updateBadge() {
  const stored  = await chrome.storage.local.get({ [ENABLED_KEY]: true });
  const enabled = stored[ENABLED_KEY];
  await chrome.action.setBadgeText({ text: enabled ? '' : 'OFF' });
  if (!enabled) await chrome.action.setBadgeBackgroundColor({ color: '#94a3b8' });
}

// ── BYOK "configured" flag ────────────────────────────────────────────────────
// Content scripts must never read the API key itself (LLM calls are made here,
// see handleLlmRequest). They only need to know whether one is set, so this
// worker mirrors the key's presence into a non-secret boolean.
const BYOK_KEY_KEY        = 'wt:byok-key';
const BYOK_CONFIGURED_KEY = 'wt:byok-configured';

async function syncByokConfigured() {
  const stored = await chrome.storage.local.get({ [BYOK_KEY_KEY]: '', [BYOK_CONFIGURED_KEY]: null });
  const configured = typeof stored[BYOK_KEY_KEY] === 'string' && !!stored[BYOK_KEY_KEY].trim();
  if (stored[BYOK_CONFIGURED_KEY] !== configured) await chrome.storage.local.set({ [BYOK_CONFIGURED_KEY]: configured });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (ENABLED_KEY in changes) updateBadge();
  if (BYOK_KEY_KEY in changes) syncByokConfigured().catch(err => console.warn('[worker] BYOK flag sync failed:', err));
});

chrome.runtime.onInstalled.addListener(updateBadge);
chrome.runtime.onStartup.addListener(updateBadge);
updateBadge();
// Also covers installs upgraded from a version without the flag.
syncByokConfigured().catch(err => console.warn('[worker] BYOK flag sync failed:', err));

// ── helpers ───────────────────────────────────────────────────────────────────

/** Stable unique key for an annotation — survives round-trips */
function annKey(a) {
  return WT_Annotations.key(a);
}

function storageKey(site, titleId, chapterId) { return `wt:${site}:${titleId}:${chapterId}`; }

function getLocal(key) {
  return chrome.storage.local.get(key).then(result => result[key]);
}
