const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read, event } = require('./helpers.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

function runner(createWorker) {
  const messages = event();
  const context = vm.createContext({ setTimeout, clearTimeout,
    chrome: { runtime: { getURL: path => path, sendMessage() {}, onMessage: messages } },
    Tesseract: { createWorker, OEM: { LSTM_ONLY: 1 }, PSM: { SINGLE_LINE: 7, SINGLE_BLOCK: 6 } },
  });
  vm.runInContext(read('extension/offscreen/ocr.js'), context);
  // Pixel conversion is orthogonal to singleton scheduling and worker recovery.
  vm.runInContext('_upscaleForOcr = async value => value;', context);
  return payload => new Promise(resolve => messages.listeners[0]({ type: 'OCR_RUN', payload }, {}, resolve));
}
test('offscreen recognition is serialized across requests from different tabs', async () => {
  let release, psm;
  const seen = [];
  const send = runner(async () => ({
    setParameters: async value => { psm = value.tessedit_pageseg_mode; },
    recognize: async input => {
      seen.push({ input, psm });
      if (input === 'one') await new Promise(resolve => { release = resolve; });
      return { data: { text: input, confidence: 90 } };
    },
  }));
  const one = send({ dataUrl: 'one', isSingleLine: true });
  const two = send({ dataUrl: 'two', isSingleLine: false });
  await tick();
  assert.deepEqual(seen, [{ input: 'one', psm: 7 }]);
  release();
  await Promise.all([one, two]);
  assert.deepEqual(seen, [{ input: 'one', psm: 7 }, { input: 'two', psm: 6 }]);
});
test('failed worker initialization can recover on the next request', async () => {
  let attempts = 0;
  const send = runner(async () => {
    if (++attempts === 1) throw new Error('initialization failed');
    return { setParameters: async () => {}, recognize: async () => ({ data: { text: 'recovered', confidence: 90 } }) };
  });
  assert.equal((await send({ dataUrl: 'one' })).ok, false);
  assert.equal((await send({ dataUrl: 'two' })).text, 'recovered');
  assert.equal(attempts, 2);
});
