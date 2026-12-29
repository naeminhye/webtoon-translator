const test = require('node:test');
const assert = require('node:assert/strict');
const { bundle } = require('./helpers.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('batch parser preserves multiline dialogue and rejects incomplete or duplicate replies', () => {
  const b = bundle();
  assert.deepEqual(Array.from(b.parseNumberedBatchResponse('1. First line\ncontinued dialogue\n2. Second line', 2)), ['First line\ncontinued dialogue', 'Second line']);
  assert.throws(() => b.parseNumberedBatchResponse('1. Only one item', 2), /incomplete/);
  assert.throws(() => b.parseNumberedBatchResponse('1. One\n1. Duplicate', 1), /duplicate/);
});
test('skew and low confidence route to vision; honorific dialogue routes to hard', () => {
  const b = bundle();
  assert.equal(b._classifyPostOcr('hello', .99, 20).tier, 'vision');
  assert.equal(b._classifyPostOcr('hello', .99, 89).tier, 'easy');
  assert.equal(b._classifyPostOcr('', .1, 0).tier, 'vision');
  assert.equal(b._classifyPostOcr('안녕하세요', .9, 0).tier, 'hard');
});
test('smart mode uses identical routing in chapter and individual flows, with vision excluded from text batching', () => {
  const b = bundle();
  const smart = { 'wt:translate-provider': 'byok', 'wt:byok-mode': 'smart' };
  for (const tier of ['easy', 'medium']) {
    assert.equal(b.translationRoute(smart, tier), 'machine');
    assert.equal(b.shouldBatchTranslation(smart, tier), false);
  }
  assert.equal(b.translationRoute(smart, 'hard'), 'llm');
  assert.equal(b.shouldBatchTranslation(smart, 'hard'), true);
  assert.equal(b.translationRoute(smart, 'vision'), 'llm');
  assert.equal(b.shouldBatchTranslation(smart, 'vision'), false);
  assert.equal(b.shouldBatchTranslation({ ...smart, 'wt:byok-mode': 'always' }, 'easy'), true);
});

function manager(options = {}) {
  const b = bundle();
  const completed = [], statuses = [];
  const manager = new b.JobManager({
    runOcr: async () => 'source', runTranslate: async () => 'translation',
    onDone: async job => completed.push(job), onStatusChange: job => statuses.push(job.status),
    findOverlap: () => 0, ...options,
  });
  const create = () => manager.create({ bbox: { x: 0, y: 0, w: 50, h: 50 }, imageEl: { naturalWidth: 400, naturalHeight: 400 }, imageIndex: 0 });
  return { manager, create, completed, statuses };
}
test('empty translation is an error and is never persisted as source text', async () => {
  const m = manager({ runTranslate: async () => '' });
  await m.create(); await tick();
  assert.equal(m.completed.length, 0);
  assert.ok(m.statuses.includes('error'));
});
test('empty OCR can proceed to vision when routing permits it', async () => {
  const m = manager({ runOcr: async job => { job._allowVision = true; return ''; } });
  await m.create(); await tick();
  assert.equal(m.completed.length, 1);
  assert.equal(m.completed[0].translatedText, 'translation');
});
test('cancelled queued OCR does not execute after an earlier job finishes', async () => {
  let release;
  const seen = [];
  const m = manager({ runOcr: async job => { seen.push(job.id); if (seen.length === 1) await new Promise(resolve => { release = resolve; }); return 'source'; } });
  await m.create();
  const second = await m.create();
  m.manager.cancel(second.id);
  release(); await tick(); await tick();
  assert.equal(seen.length, 1);
  assert.equal(m.completed.length, 1);
});
test('retry does not enqueue an already running job twice', async () => {
  let release;
  const m = manager({ runOcr: () => new Promise(resolve => { release = resolve; }) });
  const job = await m.create();
  m.manager.retry(job.id);
  assert.equal(m.manager.queuedCount(), 0);
  release('source'); await tick();
  assert.equal(m.completed.length, 1);
});
test('reused image nodes cannot OCR a new page and save it under the old page identity', async () => {
  let release, calls = 0;
  const m = manager({ runOcr: async () => {
    calls++;
    if (calls === 1) await new Promise(resolve => { release = resolve; });
    return 'source';
  } });
  await m.create();
  const img = { src: 'https://image.pstatic.net/chapter/one.jpg', naturalWidth: 400, naturalHeight: 400 };
  const second = await m.manager.create({ bbox: { x: 0, y: 0, w: 50, h: 50 }, imageEl: img, imageIndex: 1 });
  img.src = 'https://image.pstatic.net/chapter/two.jpg';
  release(); await tick(); await tick();
  assert.equal(calls, 1);
  assert.equal(second.status, 'error');
  assert.match(second.errorMessage, /Panel changed/);
});
test('strict on-device mode never sends text to Google on failure', async () => {
  const b = bundle(); let calls = 0;
  b.context.chrome.storage.local.get = async defaults => defaults;
  b.context.chrome.runtime = { id: 'test', sendMessage() { calls++; } };
  await assert.rejects(b.autoTranslate('source'), /On-device translation failed/);
  assert.equal(calls, 0);
});
test('explicit network fallback uses the background translator gateway', async () => {
  const b = bundle(); let request;
  b.context.chrome.storage.local.get = async defaults => ({ ...defaults, 'wt:allow-network-fallback': true });
  b.context.chrome.runtime = { id: 'test', sendMessage(message, cb) { request = message; cb({ ok: true, text: 'translated' }); } };
  assert.equal(await b.autoTranslate('source'), 'translated');
  assert.equal(request.type, 'TRANSLATE_TEXT');
});
test('empty on-device output cannot bypass the network-fallback setting', async () => {
  const b = bundle(); let calls = 0;
  b.context.Translator = { availability: async () => 'available', create: async () => ({ translate: async () => '' }) };
  b.context.chrome.storage.local.get = async defaults => defaults;
  b.context.chrome.runtime = { id: 'test', sendMessage() { calls++; } };
  await assert.rejects(b.autoTranslate('source'), /On-device translation failed/);
  assert.equal(calls, 0);
});
test('detector discards an in-flight response after generation reset', async () => {
  const b = bundle(); let respond, emitted = 0;
  const img = { tagName: 'IMG', isConnected: true, currentSrc: 'https://example.com/panel.jpg', naturalWidth: 400, naturalHeight: 400,
    getBoundingClientRect: () => ({ width: 400, height: 400, top: 0, left: 0, bottom: 400 }) };
  b.context.document.createElement = () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => 'data:image/jpeg;base64,a' });
  b.context.chrome.runtime = { id: 'test', sendMessage(_message, cb) { respond = cb; } };
  Object.assign(b.context.window, { scrollX: 0, scrollY: 0 });
  b.bubbleDetector.getImages = () => [img];
  b.bubbleDetector.onBoxes = () => emitted++;
  b.bubbleDetector.detectAll();
  assert.equal(typeof respond, 'function');
  b.bubbleDetector.reset();
  respond({ boxes: [{ x1: 10, y1: 10, x2: 40, y2: 40, score: .9 }] });
  await tick();
  assert.equal(emitted, 0);
  assert.equal(b.bubbleDetector.isIdle(), true);
});
