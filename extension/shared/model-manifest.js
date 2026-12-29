/**
 * shared/model-manifest.js — the downloadable ONNX models and their pinned
 * SHA-256 digests. Loaded by the service worker (background/worker.js) and the
 * offscreen document (offscreen/ocr.html) so the URL, cache name and expected
 * digest live in exactly one place.
 *
 * The digests are checked against the downloaded bytes before caching and
 * against the cached bytes before inference, so a replaced release asset or a
 * tampered cache entry is rejected. Publishing a new model means uploading it
 * under a new release tag, bumping the cache name, and updating its sha256
 * here (`sha256sum <file>`, or the asset's `digest` in the GitHub API).
 */
(function (global) {
  const RELEASES = 'https://github.com/naeminhye/webtoon-translator/releases/download/';
  const model = spec => Object.freeze(spec);
  global.WT_MODELS = Object.freeze({
    paddleDet: model({
      url: RELEASES + 'paddle-models-v1/paddle-det.onnx',
      cacheName: 'paddle-ocr-models-v1',
      sha256: 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9',
      label: 'detector', approxMB: 4.7,
    }),
    paddleRec: model({
      url: RELEASES + 'paddle-models-v1/paddle-rec-korean.onnx',
      cacheName: 'paddle-ocr-models-v1',
      sha256: 'dbbf63039d56865f21cac11de0ac0dc5d889b12c49c311bc55eea66c2da032e3',
      label: 'recognizer', approxMB: 9.9,
    }),
    comicDetector: model({
      url: RELEASES + 'comic-text-detector-v1/comic-text-detector.onnx',
      cacheName: 'comic-text-detector-models-v1',
      sha256: 'af802bfe7644e3ea1d803d06a7c7043f277a5ce89e86ad4502733a64136688a0',
      label: 'bubble detector', approxMB: 47.4,
    }),
  });

  /** Lowercase hex SHA-256 of an ArrayBuffer. */
  global.WT_sha256Hex = async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  };
})(typeof window !== 'undefined' ? window : self);
