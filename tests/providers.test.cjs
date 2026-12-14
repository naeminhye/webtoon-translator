const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { read, worker } = require('./helpers.cjs');

test('content adapters proxy requests without transmitting the API key', async () => {
  let message;
  const context = vm.createContext({ location: { protocol: 'https:' }, window: {}, AbortSignal,
    chrome: { runtime: { sendMessage: async value => { message = value; return { ok: true, text: 'translation' }; } } },
    fetch() { throw new Error('Content script must never fetch provider endpoints'); },
  });
  vm.runInContext(read('extension/shared/llm-adapters.js'), context);
  const adapter = context.window.getLlmAdapter('openai');
  assert.equal(await adapter.callApi('secret', 'model', 'prompt'), 'translation');
  assert.equal(message.type, 'LLM_REQUEST');
  assert.ok(!JSON.stringify(message).includes('secret'));
  await adapter.callVisionApi('secret', 'model', 'pixels', 'image/png', 'prompt');
  assert.equal(message.payload.operation, 'vision');
});
test('worker rejects provider substitution and missing host permission', async () => {
  const w = worker({ 'wt:translate-provider': 'byok', 'wt:byok-provider': 'openai', 'wt:byok-model': 'model', 'wt:byok-key': 'secret' });
  assert.equal((await w.send('LLM_REQUEST', { provider: 'gemini', operation: 'text', prompt: 'hello' })).ok, false);
  w.context.chrome.permissions.contains = async () => false;
  const denied = await w.send('LLM_REQUEST', { provider: 'openai', operation: 'text', prompt: 'hello' });
  assert.equal(denied.ok, false); assert.match(denied.error, /Allow provider/);
});
test('worker reads credentials itself and rejects truncated provider output', async () => {
  const w = worker({ 'wt:translate-provider': 'byok', 'wt:byok-provider': 'openai', 'wt:byok-model': 'configured-model', 'wt:byok-key': 'stored-secret' });
  let options;
  w.context.fetch = async (_url, init) => { options = init; return { ok: true, json: async () => ({ choices: [{ finish_reason: 'length', message: { content: 'incomplete' } }] }) }; };
  const result = await w.send('LLM_REQUEST', { provider: 'openai', operation: 'text', prompt: 'hello', apiKey: 'forged', model: 'forged' });
  assert.equal(result.ok, false); assert.match(result.error, /truncated/);
  assert.equal(options.headers.Authorization, 'Bearer stored-secret');
  assert.equal(JSON.parse(options.body).model, 'configured-model');
  assert.ok(options.signal);
});
test('Google gateway validates inputs and surfaces transport failure', async () => {
  const w = worker();
  assert.equal((await w.send('TRANSLATE_TEXT', { text: '', targetLang: 'vi' })).ok, false);
  assert.equal((await w.send('TRANSLATE_TEXT', { text: 'text', targetLang: 'invalid' })).ok, false);
  w.context.fetch = async () => ({ ok: false, status: 429 });
  const result = await w.send('TRANSLATE_TEXT', { text: 'text', targetLang: 'vi' });
  assert.equal(result.ok, false); assert.match(result.error, /429/);
});
const { bundle } = require('./helpers.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));

test('worker mirrors only the presence of the API key into a non-secret flag', async () => {
  const w = worker({ 'wt:byok-key': 'secret' });
  await flush();
  assert.equal(w.db['wt:byok-configured'], true); // set on startup for upgraded installs
  const changed = changes => w.context.chrome.storage.onChanged.listeners.forEach(fn => fn(changes, 'local'));
  w.db['wt:byok-key'] = '   ';
  changed({ 'wt:byok-key': { newValue: '   ' } });
  await flush();
  assert.equal(w.db['wt:byok-configured'], false);
  w.db['wt:byok-key'] = 'new-secret';
  changed({ 'wt:byok-key': { newValue: 'new-secret' } });
  await flush();
  assert.equal(w.db['wt:byok-configured'], true);
});

function byokBundle(stored) {
  const b = bundle(); const requested = [], keysSeen = [];
  b.context.chrome.storage.local.get = async defaults => {
    requested.push(...Object.keys(defaults));
    return { ...defaults, ...Object.fromEntries(Object.keys(defaults).filter(k => k in stored).map(k => [k, stored[k]])) };
  };
  b.context.getLlmAdapter = () => ({
    callApi: async (apiKey, _model, prompt) => { keysSeen.push(apiKey); return prompt.includes('1.') ? '1. translated' : 'translated'; },
  });
  return { b, requested, keysSeen };
}
const byokSettings = { 'wt:translate-provider': 'byok', 'wt:byok-provider': 'openai', 'wt:byok-model': 'model', 'wt:byok-key': 'secret' };

test('content script translates with BYOK without ever reading the API key', async () => {
  const { b, requested, keysSeen } = byokBundle({ ...byokSettings, 'wt:byok-configured': true });
  assert.equal(await b.autoTranslate('source'), 'translated');
  assert.deepEqual(Array.from(await b.autoTranslateBatch(['source'])), ['translated']);
  assert.ok(!requested.includes('wt:byok-key'), 'content script requested the API key from storage');
  assert.ok(keysSeen.length >= 2 && keysSeen.every(key => key === null));
});
test('content script treats BYOK as unconfigured until the worker sets the flag', async () => {
  const { b, keysSeen } = byokBundle(byokSettings); // key stored, flag not yet mirrored
  await assert.rejects(b.autoTranslate('source'), /not configured/);
  assert.equal(keysSeen.length, 0);
});
test('content script source never references the stored API key', () => {
  assert.ok(!read('extension/content/bundle.js').includes('wt:byok-key'));
});
