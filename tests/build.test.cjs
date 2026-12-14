const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { root, read } = require('./helpers.cjs');

test('production build strips developer controls and includes every declared runtime dependency', () => {
  const build = spawnSync(process.execPath, ['scripts/build.js'], { cwd: root, encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const source = read('dist/content/bundle.js');
  new vm.Script(source);
  assert.ok(!source.includes("document.body.appendChild(devBtn)"));
  assert.ok(!source.includes('class SidePanel'));
  assert.ok(source.includes('function chapterScrollRoot('));
  assert.ok(!source.includes('window.__WT_BENCH__ ='));
  assert.ok(!fs.existsSync(path.join(root, 'dist/bench')));
  assert.ok(!fs.existsSync(path.join(root, 'dist/content/index.js')));
  assert.ok(!fs.existsSync(path.join(root, 'dist/vendor/ort/ort-wasm-simd-threaded.jsep.wasm')));
  const manifest = JSON.parse(read('dist/manifest.json'));
  for (const file of [...manifest.content_scripts[0].js, ...manifest.content_scripts[0].css, manifest.background.service_worker]) {
    assert.ok(fs.existsSync(path.join(root, 'dist', file)), file);
  }
  assert.equal(manifest.content_scripts[0].js[0], 'shared/annotations.js');
});
