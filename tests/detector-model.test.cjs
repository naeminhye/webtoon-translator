const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read, event, worker, bundle, sha256Hex, pinModels } = require('./helpers.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('missing detector model is reported before fetching panel pixels or starting inference', async () => {
  const w = worker(); const urls = [];
  w.context.caches = { open: async () => ({ match: async () => undefined }) };
  w.context.chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  w.context.fetch = async url => { urls.push(url); return new Response('', { status: 404 }); };
  const result = await w.send('DETECT_BUBBLES', { imageUrl: 'https://example.com/panel.jpg', sy: 0, sh: 1, tileIndex: 'one' });
  assert.equal(result.errorCode, 'MODEL_NOT_INSTALLED');
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith('chrome-extension://test/models/'));
});
test('locally bundled detector model counts as installed', async () => {
  const w = worker();
  w.context.caches = { open: async () => ({ match: async () => undefined }) };
  w.context.chrome.runtime.getURL = path => path;
  w.context.fetch = async () => new Response(new Uint8Array(2048));
  assert.equal((await w.send('COMIC_DETECTOR_STATUS')).det, 'bundled');
});
test('successful download notifies reader tabs, including an already-cached model', async () => {
  const w = worker(); const messages = [];
  const pinned = w.context.WT_MODELS.comicDetector.sha256;
  w.context.caches = { open: async () => ({ match: async () => new Response(new Uint8Array(2048), { headers: { 'X-WT-SHA256': pinned } }) }) };
  w.context.chrome.runtime.getManifest = () => ({ content_scripts: [{ matches: ['https://comic.naver.com/*'] }] });
  w.context.chrome.tabs.query = (_query, callback) => callback([{ id: 7 }]);
  w.context.chrome.tabs.sendMessage = (id, message) => messages.push({ id, message });
  assert.equal((await w.send('COMIC_DETECTOR_DOWNLOAD')).ok, true);
  assert.equal(messages[0].id, 7);
  assert.equal(messages[0].message.type, 'DETECTOR_MODEL_CHANGED');
  assert.equal(messages[0].message.available, true);
});
test('missing model pauses all queued tiles and resumes after installation reset', async () => {
  const b = bundle(); let installed = false, calls = 0, notices = 0;
  const images = [1, 2, 3].map(id => ({ tagName: 'IMG', isConnected: true,
    currentSrc: `https://example.com/panel-${id}.jpg`, naturalWidth: 400, naturalHeight: 400,
    getBoundingClientRect: () => ({ width: 400, height: 400, top: 0, left: 0, bottom: 400 }),
  }));
  b.context.document.createElement = () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => 'data:image/jpeg;base64,a' });
  b.context.chrome.runtime = { id: 'test', sendMessage(_message, callback) {
    calls++;
    callback(installed ? { boxes: [] } : { errorCode: 'MODEL_NOT_INSTALLED', error: 'Install detector model' });
  } };
  b.bubbleDetector.getImages = () => images;
  b.bubbleDetector.onBoxes = () => {};
  b.bubbleDetector.onUnavailable = () => notices++;
  b.bubbleDetector.detectAll(); await tick();
  b.bubbleDetector.detectAll(); await tick();
  assert.equal(calls, 1);
  assert.equal(notices, 1);
  assert.equal(b.bubbleDetector.isIdle(), true);
  installed = true; b.bubbleDetector.reset(); b.bubbleDetector.detectAll(); await tick();
  assert.equal(calls, 4);
  assert.equal(b.bubbleDetector.failureCount(), 0);
});

function offscreen({ pinned } = {}) {
  let created = 0, runs = 0, cacheReads = 0;
  const context = vm.createContext({ console: { info() {}, warn() {}, debug() {} }, navigator: {}, performance,
    chrome: { runtime: { getURL: path => path, onMessage: event() } },
    caches: { open: async () => { cacheReads++; return { match: async () => new Response(new Uint8Array(2048)) }; } },
    ort: { env: { wasm: {} }, Tensor: class {}, InferenceSession: { create: async () => {
      created++; return { run: async () => { runs++; } };
    } } },
  });
  context.self = context;
  context.crypto = require('node:crypto').webcrypto;
  vm.runInContext(read('extension/shared/model-manifest.js'), context);
  pinModels(context, pinned ?? sha256Hex(new Uint8Array(2048)));
  vm.runInContext(read('extension/offscreen/ort-runner.js'), context);
  return { context, counts: () => ({ created, runs, cacheReads }) };
}
test('opening the shared OCR document does not initialize an unused detector', async () => {
  const o = offscreen(); await o.context._ortJobQueue;
  assert.deepEqual(o.counts(), { created: 0, runs: 0, cacheReads: 0 });
});
test('first detector session is still warmed once and reused', async () => {
  const o = offscreen();
  await Promise.all([o.context.getSession(), o.context.getSession()]);
  assert.deepEqual(o.counts(), { created: 1, runs: 1, cacheReads: 1 });
});
test('cached detector bytes that do not match the pinned digest are refused before inference', async () => {
  const o = offscreen({ pinned: 'f'.repeat(64) });
  await assert.rejects(o.context.getSession(), /integrity check/);
  assert.equal(o.counts().created, 0);
});
