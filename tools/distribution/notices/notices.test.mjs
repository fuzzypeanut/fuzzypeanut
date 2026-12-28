// Run by tests/notice-policy.sh.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bundled, notices } from './notices.mjs';

// `a` is pre-built. It declares `b`, which the application also imports itself, and contains `vendored`, which nothing
// declares.
function fixture(changes = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'notices-'));
  const files = {
    'package-lock.json': JSON.stringify({ packages: { 'node_modules/a': { dependencies: { b: '^1.0.0' } },
      'node_modules/b': {}, 'node_modules/c': {} } }),
    'node_modules/a/package.json': '{"name":"a","version":"1.0.0","license":"MIT"}',
    'node_modules/a/LICENSE': 'Text of a */',
    'node_modules/a/index.js': '/*! (c) Vendor */run();',
    'node_modules/a/index.js.map': JSON.stringify({ sources: ['../src/a.js', '../node_modules/vendored/index.js', '../node_modules/b/index.js'],
      sourcesContent: ['', '// Copyright Hidden\nrun()', ''] }),
    'node_modules/b/package.json': '{"name":"b","version":"1.0.2","license":"MIT"}',
    'node_modules/b/LICENSE': 'Text of b',
    'node_modules/b/index.js': 'b();',
    'node_modules/c/package.json': '{"name":"c","version":"1.0.0","license":"ISC"}',
    'node_modules/c/LICENSE': 'Text of c',
    'licenses/a-1.0.0.txt': `Reviewed\n${'-'.repeat(78)}\nvendored 3.0.0 (MIT)\nText of vendored\n${'-'.repeat(78)}\nb 1.0.1 (MIT)\nText of b\n`,
    ...changes,
  };
  for (const [name, text] of Object.entries(files)) {
    if (text === null) continue;
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  const id = (name) => path.join(root, 'node_modules', name, 'index.js');
  const chunk = { type: 'chunk', code: 'run();', modules: { [id('a')]: { renderedLength: 1 }, [id('b')]: { renderedLength: 1 } } };
  return { root, chunk, licenses: [path.join(root, 'licenses')] };
}
const packages = (changes) => {
  const { root, chunk, licenses } = fixture(changes);
  return bundled(chunk, () => [], licenses, root);
};
const names = (found) => found.map(entry => `${entry.name} ${entry.version}`);

it('lists what a pre-built package contains, in the version it contains', () => {
  const found = packages();
  assert.deepEqual(names(found), ['a 1.0.0', 'vendored 3.0.0', 'b 1.0.1', 'b 1.0.2']);
  assert.deepEqual(found[0].comments, ['/*! (c) Vendor */', '// Copyright Hidden']);
});

it('refuses vendored code that its source map names and no reviewed file covers', () => {
  assert.throws(() => packages({ 'licenses/a-1.0.0.txt': null }), /a 1\.0\.0 contains b, vendored\./);
  assert.throws(() => packages({ 'node_modules/a/package.json': '{"name":"a","version":"1.1.0","license":"MIT"}' }), /a 1\.1\.0 contains b, vendored\./);
});

it('takes the declared dependencies of a pre-built package without a source map, also when the application imports one', () => {
  assert.deepEqual(names(packages({ 'licenses/a-1.0.0.txt': null, 'node_modules/a/index.js.map': null })), ['a 1.0.0', 'b 1.0.2']);
  const lock = JSON.stringify({ packages: { 'node_modules/a': { dependencies: { b: '^1.0.0', c: '^1.0.0' } }, 'node_modules/b': {}, 'node_modules/c': {} } });
  assert.deepEqual(names(packages({ 'licenses/a-1.0.0.txt': null, 'node_modules/a/index.js.map': null, 'package-lock.json': lock })),
    ['a 1.0.0', 'b 1.0.2', 'c 1.0.0']);
});

it('takes the other declared dependencies of a pre-built package that imports one', () => {
  const run = (changes = {}) => {
    const { root, chunk } = fixture({ 'licenses/a-1.0.0.txt': null, 'node_modules/a/index.js.map': null, ...changes,
      'package-lock.json': JSON.stringify({ packages: { 'node_modules/a': { dependencies: { b: '^1.0.0', c: '^1.0.0' } }, 'node_modules/b': {}, 'node_modules/c': { dependencies: { d: '^1.0.0' } }, 'node_modules/d': {} } }),
      'node_modules/d/package.json': '{"name":"d","version":"1.0.0","license":"MIT"}', 'node_modules/d/LICENSE': 'Text of d' });
    const b = path.join(root, 'node_modules/b/index.js');
    return names(bundled(chunk, id => id === b ? [] : [b], [], root));
  };
  const all = ['a 1.0.0', 'b 1.0.2', 'c 1.0.0', 'd 1.0.0'];
  assert.deepEqual(run(), all);
  // Sources beside the pre-built file say nothing about it; a command line tool explains the dependency.
  assert.deepEqual(run({ 'node_modules/a/src/index.js': "import c from 'c'" }), all);
  assert.deepEqual(run({ 'node_modules/a/package.json': '{"name":"a","version":"1.0.0","license":"MIT","bin":{"a":"bin/a"}}',
    'node_modules/a/bin/a': "require('c')" }), all.slice(0, 2));
});

const run = (changes) => {
  const { root, chunk, licenses } = fixture(changes);
  notices(licenses, root).generateBundle.call({ getModuleInfo: () => null }, {}, { 'main.js': chunk });
  return chunk.code;
};

it('does not take a NOTICE for a license, and adds it to one', () => {
  const b = { 'node_modules/b/LICENSE': null, 'node_modules/b/NOTICE': 'Attribution of b' };
  const readme = '# b\n\n## License\n\nPermission is hereby granted by b\n';
  assert.throws(() => run(b), /No license text for bundled b 1\.0\.2 \(MIT\)/);
  assert.throws(() => run({ ...b, 'node_modules/b/LICENSE': '\n' }), /No license text for bundled b 1\.0\.2 \(MIT\)/);
  for (const [changes, text] of [[{ 'node_modules/b/README.md': readme }, 'Permission is hereby granted by b'],
    [{ 'node_modules/b/LICENSE': 'Text of b' }, 'Text of b'],
    [{ 'licenses/b-1.0.2.txt': `Reviewed\n${'-'.repeat(78)}\nb 1.0.2 (MIT)\nReviewed text of b\n` }, 'Reviewed text of b']]) {
    assert.ok(run({ ...b, ...changes }).includes(`b 1.0.2 (MIT)\n\n${text}\n\nAttribution of b`), text);
  }
});

it('puts the texts in the module and refuses a package without one', () => {
  const code = run();
  assert.match(code, /^run\(\);\n\/\*! @license\n/);
  assert.equal(code.indexOf('*/'), code.length - 3);
  for (const text of ['a 1.0.0 (MIT)\n\nText of a * /', 'Text of vendored', '// Copyright Hidden']) assert.ok(code.includes(text), text);
  assert.throws(() => run({ 'node_modules/b/LICENSE': null, 'node_modules/b/README.md': '# b\n\n## License\n\nMIT\n' }), /No license text for bundled b 1\.0\.2 \(MIT\)/);
});
