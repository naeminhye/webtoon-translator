const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read, worker, sha256Hex } = require('./helpers.cjs');

test('background-created OCR crops are returned for vision fallback', async () => {
  const w = worker();
  vm.runInContext("fetchAndCrop = async () => 'data:image/png;base64,crop'; tesseractRun = async () => ({ ok: true, text: '', confidence: 10 });", w.context);
  const result = await w.send('OCR_REGION', { imageUrl: 'https://example.com/panel', bbox: { x: 0, y: 0, w: 10, h: 10 }, refineCrop: false });
  assert.equal(result.ok, true);
  assert.equal(result.dataUrl, 'data:image/png;base64,crop');
  assert.equal(w.db['wt:ocr-stats'].tesseract.count, 1);
});
test('concurrent offscreen initialization is deduplicated and closed documents can reopen', async () => {
  const w = worker(); let exists = false, created = 0;
  w.context.chrome.offscreen = { hasDocument: async () => exists, createDocument: async () => { created++; exists = true; } };
  await Promise.all([w.context.ensureOffscreen(), w.context.ensureOffscreen(), w.context.ensureOffscreen()]);
  assert.equal(created, 1);
  exists = false;
  await w.context.ensureOffscreen();
  assert.equal(created, 2);
});
test('inference timeout resets the offscreen engine instead of leaving the global queue stuck', async () => {
  const w = worker(); let timer, closed = false;
  w.context.setTimeout = callback => { timer = callback; return 1; };
  w.context.clearTimeout = () => {};
  w.context.chrome.offscreen = { hasDocument: async () => true, closeDocument: async () => { closed = true; } };
  w.context.chrome.runtime.sendMessage = () => new Promise(() => {});
  const request = w.context.runOffscreen({ type: 'OCR_RUN' });
  await new Promise(resolve => setImmediate(resolve));
  await timer();
  await assert.rejects(request, /Inference timed out/);
  assert.equal(closed, true);
});
test('model downloads are accepted only when they match the pinned digest', async () => {
  const w = worker();
  const good = new Uint8Array(2048).fill(7);
  const pinned = sha256Hex(good);
  await assert.rejects(w.context.verifiedModelResponse(new Response(good), undefined), /pinned digest/);
  await assert.rejects(w.context.verifiedModelResponse(new Response('x'.repeat(2000), { headers: { 'Content-Type': 'text/html' } }), pinned), /document/);
  await assert.rejects(w.context.verifiedModelResponse(new Response('tiny'), pinned), /size/);
  const tampered = new Uint8Array(2048).fill(8);
  await assert.rejects(w.context.verifiedModelResponse(new Response(tampered), pinned), /integrity/);
  const result = await w.context.verifiedModelResponse(new Response(good), pinned);
  assert.equal(result.headers.get('X-WT-SHA256'), pinned);
  assert.equal((await result.arrayBuffer()).byteLength, 2048);
});
test('a tampered release asset is never cached and the download reports failure', async () => {
  const w = worker(); const stored = new Map();
  w.context.caches = { open: async () => ({
    match: async url => stored.get(url), put: async (url, res) => { stored.set(url, res); }, delete: async url => stored.delete(url),
  }) };
  w.context.fetch = async () => new Response(new Uint8Array(4096).fill(1));
  const result = await w.send('PADDLE_MODELS_DOWNLOAD');
  assert.equal(result.ok, false);
  assert.match(result.error, /integrity/);
  assert.equal(stored.size, 0);
});
test('cache entries stored without the pinned digest count as missing and are evicted', async () => {
  const w = worker(); const stored = new Map();
  const { comicDetector } = w.context.WT_MODELS;
  stored.set(comicDetector.url, new Response(new Uint8Array(2048), { headers: { 'X-WT-SHA256': '0'.repeat(64) } }));
  w.context.caches = { open: async () => ({ match: async url => stored.get(url), delete: async url => stored.delete(url) }) };
  w.context.chrome.runtime.getURL = path => path;
  w.context.fetch = async () => new Response('', { status: 404 }); // no bundled dev copy
  assert.equal((await w.send('COMIC_DETECTOR_STATUS')).det, 'missing');
  assert.equal(stored.has(comicDetector.url), false);
});
test('pinned model digests are well-formed and their URLs match the offscreen runners', () => {
  const context = vm.createContext({ self: {} });
  vm.runInContext(read('extension/shared/model-manifest.js'), context);
  for (const spec of Object.values(context.self.WT_MODELS)) {
    assert.match(spec.sha256, /^[a-f0-9]{64}$/);
    assert.match(spec.url, /^https:\/\/github\.com\/naeminhye\/webtoon-translator\/releases\/download\//);
  }
  for (const page of ['extension/offscreen/ocr.html', 'extension/bench/bench-offscreen.html']) {
    const html = read(page);
    assert.ok(html.indexOf('shared/model-manifest.js') < html.indexOf('ort-runner.js'), `${page} must load the manifest before the runners`);
  }
});
test('OCR stats reset is serialized with pending updates', async () => {
  const w = worker();
  await Promise.all([w.context.recordOcrStat('tesseract', 20), w.send('RESET_OCR_STATS'), w.context.recordOcrStat('tesseract', 80)]);
  assert.equal(w.db['wt:ocr-stats'].tesseract.count, 1);
  assert.equal(w.db['wt:ocr-stats'].tesseract.confSum, 80);
});
function laneHarness() {
  const w = worker(); const timers = [], sent = [];
  w.context.setTimeout = callback => { timers.push(callback); return timers.length; };
  w.context.clearTimeout = () => {};
  w.context.chrome.offscreen = { hasDocument: async () => true, closeDocument: async () => {} };
  w.context.chrome.runtime.sendMessage = message => new Promise(resolve => sent.push({ message, resolve }));
  return { w, timers, sent };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('queued offscreen jobs do not start their timeout until they are dispatched', async () => {
  const { w, timers, sent } = laneHarness();
  const jobs = [1, 2, 3].map(n => w.context.runOffscreen({ type: 'OCR_RUN', payload: { n } }));
  await settle();
  // Only the job the engine is actually running is on the clock.
  assert.equal(sent.length, 1);
  assert.equal(timers.length, 1);
  sent[0].resolve({ ok: true, n: 1 });
  await settle();
  assert.equal(sent.length, 2);
  assert.equal(timers.length, 2);
  sent[1].resolve({ ok: true, n: 2 });
  await settle();
  sent[2].resolve({ ok: true, n: 3 });
  assert.deepEqual((await Promise.all(jobs)).map(r => r.n), [1, 2, 3]);
});
test('Tesseract and ONNX jobs are dispatched independently', async () => {
  const { w, sent } = laneHarness();
  w.context.runOffscreen({ type: 'OCR_RUN' });
  w.context.runOffscreen({ type: 'OCR_RUN' });
  w.context.runOffscreen({ type: 'DETECT_RUN' });
  w.context.runOffscreen({ type: 'PADDLE_OCR_RUN' }); // shares the ONNX queue with detection
  await settle();
  assert.deepEqual(sent.map(s => s.message.type), ['OCR_RUN', 'DETECT_RUN']);
});
test('a timed-out job does not block the jobs queued behind it', async () => {
  const { w, timers, sent } = laneHarness();
  const first = w.context.runOffscreen({ type: 'DETECT_RUN' });
  const second = w.context.runOffscreen({ type: 'DETECT_RUN' });
  await settle();
  await timers[0]();
  await assert.rejects(first, /timed out/);
  await settle();
  assert.equal(sent.length, 2);
  sent[1].resolve({ boxes: [] });
  assert.deepEqual(Array.from((await second).boxes), []);
});
