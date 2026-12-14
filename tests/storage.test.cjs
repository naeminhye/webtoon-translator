const test = require('node:test');
const assert = require('node:assert/strict');
const { worker, meta, annotation } = require('./helpers.cjs');
const key = 'wt:naver:123:1';

test('concurrent chapter saves retain every annotation', async () => {
  const w = worker();
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation(`a${i}`)] })));
  assert.ok(results.every(r => r.ok));
  assert.equal(w.db[key].annotations.length, 25);
});
test('save, delete, and another save execute in request order', async () => {
  const w = worker();
  await Promise.all([
    w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation()] }),
    w.send('DELETE_ANNOTATION', { ...meta, annKey: 'one' }),
    w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation('two')] }),
  ]);
  assert.deepEqual(w.db[key].annotations.map(a => a.id), ['two']);
});
test('clear rejects late saves from an older chapter generation', async () => {
  const w = worker();
  const cleared = await w.send('CLEAR_CHAPTER', meta);
  const stale = await w.send('SAVE_TRANSLATIONS', { ...meta, revision: 0, annotations: [annotation()] });
  assert.equal(cleared.revision, 1);
  assert.equal(stale.ok, false);
  assert.equal(w.db[key].annotations.length, 0);
});
test('legacy annotations migrate once and retain stable identity', async () => {
  const legacy = annotation(); delete legacy.id;
  const w = worker({ [key]: { ...meta, annotations: [legacy] } });
  const first = await w.send('LOAD_TRANSLATIONS', meta);
  const second = await w.send('LOAD_TRANSLATIONS', meta);
  assert.ok(first.annotations[0].id);
  assert.equal(first.annotations[0].id, second.annotations[0].id);
});
test('resizing updates the same ID and languages coexist at identical coordinates', async () => {
  const w = worker();
  await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation(), annotation('english', { language: 'en' })] });
  await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation('one', { bbox: { x: 30, y: 30, w: 40, h: 40 } })] });
  assert.equal(w.db[key].annotations.length, 2);
  const english = await w.send('LOAD_TRANSLATIONS', { ...meta, language: 'en' });
  assert.equal(english.annotations.length, 1);
  assert.equal(english.annotations[0].id, 'english');
});
test('quota errors are returned and do not poison the chapter queue', async () => {
  const w = worker(); w.failWrites(true);
  const failed = await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation()] });
  assert.equal(failed.ok, false); assert.match(failed.error, /QUOTA/);
  w.failWrites(false);
  assert.equal((await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation()] })).ok, true);
});
test('unknown chapter identity and malformed bounds are rejected', async () => {
  const w = worker();
  assert.equal((await w.send('SAVE_TRANSLATIONS', { ...meta, chapterId: 'unknown', annotations: [annotation()] })).ok, false);
  assert.equal((await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation('bad', { bbox: { x: 0, y: 0, w: -1, h: 10 } })] })).ok, false);
  assert.equal(w.db[key], undefined);
});
test('export excludes credentials and importing twice is idempotent', async () => {
  const w = worker({ 'wt:byok-key': 'secret' });
  await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation()] });
  const exported = await w.send('EXPORT_CHAPTER', meta);
  const jsonString = JSON.stringify(exported.exportData);
  assert.ok(!jsonString.includes('secret'));
  await w.send('IMPORT_FILE', { jsonString }); await w.send('IMPORT_FILE', { jsonString });
  assert.equal(w.db[key].annotations.length, 1);
});
test('invalid backup is fully validated before any chapter is written', async () => {
  const w = worker();
  const data = { schemaVersion: 1, ...meta, chapters: [
    { ...meta, annotations: [annotation()] },
    { ...meta, chapterId: '2', annotations: [annotation('bad', { translatedText: '' })] },
  ] };
  const result = await w.send('IMPORT_FILE', { jsonString: JSON.stringify(data) });
  assert.equal(result.ok, false); assert.equal(w.db[key], undefined);
});
test('storage usage reports extension storage', async () => {
  const w = worker({ example: 'stored' });
  const result = await w.send('GET_STORAGE_USAGE');
  assert.equal(result.quota, 10485760); assert.ok(result.usage > 0);
});
test('invalid legacy records are quarantined instead of locking the chapter', async () => {
  const blank = annotation('blank', { translatedText: '' });
  const noBox = annotation('nobox'); delete noBox.bbox;
  const legacyValid = annotation(); delete legacyValid.id;
  const w = worker({ [key]: { ...meta, annotations: [blank, legacyValid, noBox] } });

  const loaded = await w.send('LOAD_TRANSLATIONS', meta);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.annotations.length, 1);
  assert.equal(loaded.annotations[0].translatedText, 'translation');
  // Nothing the user wrote is discarded: the rejected records are kept aside.
  assert.deepEqual(w.db[key].quarantinedAnnotations.map(a => a.id), ['blank', 'nobox']);
  assert.equal(w.db[key].annotations.length, 1);

  assert.equal((await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation('new')] })).ok, true);
  const removed = await w.send('DELETE_ANNOTATION', { ...meta, annKey: 'new' });
  assert.equal(removed.ok, true); assert.equal(removed.removed, 1);
  assert.equal(w.db[key].quarantinedAnnotations.length, 2);
});
test('saving into a chapter with invalid legacy data succeeds without an initial load', async () => {
  const w = worker({ [key]: { ...meta, annotations: [annotation('blank', { translatedText: '  ' })] } });
  const saved = await w.send('SAVE_TRANSLATIONS', { ...meta, annotations: [annotation('fresh')] });
  assert.equal(saved.ok, true);
  assert.deepEqual(w.db[key].annotations.map(a => a.id), ['fresh']);
  assert.deepEqual(w.db[key].quarantinedAnnotations.map(a => a.id), ['blank']);
});
test('a chapter whose annotations field is corrupt still loads', async () => {
  const w = worker({ [key]: { ...meta, annotations: null } });
  const loaded = await w.send('LOAD_TRANSLATIONS', meta);
  assert.equal(loaded.ok, true);
  assert.deepEqual(Array.from(loaded.annotations), []);
});
