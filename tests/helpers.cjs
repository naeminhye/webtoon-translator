const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener(fn) { this.listeners = this.listeners.filter(item => item !== fn); } });

function worker(initial = {}) {
  const db = structuredClone(initial);
  let failWrites = false;
  const messages = event();
  const context = vm.createContext({ console, URL, Response, AbortSignal, setTimeout, clearTimeout, crypto: webcrypto, structuredClone });
  context.self = context;
  context.chrome = {
    runtime: { onMessage: messages, onInstalled: event(), onStartup: event(), sendMessage: async () => ({ ok: true }) },
    storage: { onChanged: event(), local: {
      QUOTA_BYTES: 10485760,
      async get(keys) {
        await Promise.resolve();
        if (keys == null) return structuredClone(db);
        if (typeof keys === 'string') return { [keys]: structuredClone(db[keys]) };
        if (Array.isArray(keys)) return Object.fromEntries(keys.map(key => [key, structuredClone(db[key])]));
        return { ...structuredClone(keys), ...Object.fromEntries(Object.keys(keys).filter(key => key in db).map(key => [key, structuredClone(db[key])])) };
      },
      async set(values) { if (failWrites) throw new Error('QUOTA_BYTES exceeded'); Object.assign(db, structuredClone(values)); },
      async remove(key) { delete db[key]; },
      async getBytesInUse() { return Buffer.byteLength(JSON.stringify(db)); },
    } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: { query: (_query, cb) => cb([]) },
    permissions: { contains: async () => true },
  };
  vm.runInContext(read('extension/shared/annotations.js'), context);
  vm.runInContext(read('extension/shared/llm-adapters.js'), context);
  vm.runInContext(read('extension/shared/model-manifest.js'), context);
  vm.runInContext(read('extension/background/worker.js').replace(/^import .*;\r?\n/gm, ''), context);
  return { context, db, failWrites(value) { failWrites = value; }, send(type, payload) {
    return new Promise((resolve, reject) => {
      try { messages.listeners[0]({ type, payload }, { id: 'test' }, resolve); } catch (err) { reject(err); }
    });
  } };
}

function bundle() {
  const context = vm.createContext({ console: { log() {}, info() {}, warn() {} }, URL, URLSearchParams, AbortSignal,
    setTimeout, clearTimeout, performance, crypto: webcrypto, location: { protocol: 'chrome-extension:' },
    document: {}, window: { __WT_BENCH_LOAD__: true, addEventListener() {} },
    chrome: { storage: { local: {}, onChanged: event() } },
  });
  Object.assign(context, context.window);
  context.window = context;
  context.self = context;
  vm.runInContext(read('extension/shared/annotations.js'), context);
  vm.runInContext(read('extension/content/bundle.js'), context);
  return { context, ...context.window.__WT_BENCH__ };
}
const sha256Hex = bytes => require('node:crypto').createHash('sha256').update(Buffer.from(bytes)).digest('hex');
// Replaces the context's pinned model digests (shared/model-manifest.js) with
// `sha256` so tests can use small fake model files.
function pinModels(context, sha256) {
  context.WT_MODELS = Object.fromEntries(Object.entries(context.WT_MODELS).map(([name, spec]) => [name, { ...spec, sha256 }]));
}
const meta = { site: 'naver', titleId: '123', chapterId: '1' };
const annotation = (id = 'one', overrides = {}) => ({ id, imageHash: 'panel', bbox: { x: 10, y: 10, w: 20, h: 20 }, originalText: 'source', translatedText: 'translation', language: 'vi', createdAt: '2026-11-17T00:00:00Z', ...overrides });
module.exports = { read, root, event, worker, bundle, meta, annotation, sha256Hex, pinModels };
