// index.d.ts against a host's use of it and against what src/index.js
// exports. The repo has no TypeScript of its own: the compile runs with the
// tsc of TSC or the one on the PATH, and is skipped without either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const path = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const read = (p) => readFileSync(path(p), 'utf8');

test('a host written in TypeScript compiles', (t) => {
  const tsc = process.env.TSC ?? 'tsc';
  if (spawnSync(tsc, ['--version']).status !== 0) return t.skip('no tsc: set TSC to one');
  if (!existsSync(path('pkg/treapwriter_wasm.d.ts'))) return t.skip('web/pkg is not built');
  const out = spawnSync(tsc, [
    '--noEmit', '--strict', '--target', 'es2022', '--module', 'es2022', '--moduleResolution', 'node',
    '--lib', 'es2022,dom,dom.iterable', path('test/types-consumer.ts'),
  ], { encoding: 'utf8' });
  assert.equal(out.stdout + out.stderr, '');
});

test('index.d.ts names what the module exports, and nothing else', () => {
  const source = read('src/index.js');
  const names = new Set([...source.matchAll(/^export (?:async )?(?:function|class|const) (\w+)/gm)].map((m) => m[1]));
  for (const [, list] of source.matchAll(/^export \{([^}]*)\}/gm)) {
    for (const item of list.split(',')) names.add(item.trim().split(/\s+as\s+/).at(-1));
  }
  const types = read('index.d.ts');
  const declared = new Set([...types.matchAll(/^export (?:declare )?(?:function|class|const) (\w+)/gm)].map((m) => m[1]));
  assert.deepEqual([...declared].sort(), [...names].filter(Boolean).sort());
});

test('index.d.ts and the guide name every highlight that the editor has', () => {
  const taken = new Set();
  for (const file of readdirSync(path('src/dom'))) {
    const source = read(`src/dom/${file}`);
    for (const [, given] of source.matchAll(/highlights\.define\(([^)]*)/g)) {
      const names = given.startsWith('HIGHLIGHTS') ? source.match(/const HIGHLIGHTS = \{[^}]*/)[0] : given;
      for (const [, name] of names.matchAll(/'?([\w-]+)'?: '/g)) taken.add(name);
    }
  }
  assert.ok(taken.size > 1);
  const said = read('index.d.ts').match(/The names ([^.]*) are\s+(?:\* )?taken/)[1].match(/[\w-]+/g).filter((w) => w !== 'and');
  assert.deepEqual(said.sort(), [...taken].sort());
  const guide = read('../docs/plugins.md').match(/The editor has ([^.]*)\./)[1].match(/[\w-]+/g).filter((w) => w !== 'and');
  assert.deepEqual(guide.sort(), [...taken].sort());
});

test('the package has every file that the guides load', () => {
  const pkg = JSON.parse(read('package.json'));
  const given = new Set(Object.values(pkg.exports).map((x) => (typeof x === 'string' ? x : x.default)));
  for (const guide of ['usage', 'plugins']) {
    for (const [, file] of read(`../docs/${guide}.md`).matchAll(/(?:from |href=)['"]\/web\/([^'"]+)['"]/g)) {
      assert.ok(given.has(`./${file}`), `${file} is not exported`);
    }
  }
});

test('the package lists the files its exports name', () => {
  const pkg = JSON.parse(read('package.json'));
  const targets = Object.values(pkg.exports).flatMap((x) => (typeof x === 'string' ? [x] : Object.values(x))).map((x) => x.slice(2));
  for (const file of targets) {
    assert.ok(file === 'package.json' || pkg.files.some((f) => file === f || file.startsWith(`${f}/`)), `${file} is not published`);
    if (!file.startsWith('pkg/')) assert.ok(existsSync(path(file)), `${file} does not exist`);
  }
  for (const [, url] of read('treapwriter.css').matchAll(/url\('([^']+)'\)/g)) {
    assert.ok(pkg.files.some((f) => url === f || url.startsWith(`${f}/`)), `${url} is not published`);
  }
});
