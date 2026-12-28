// Run by tests/notice-policy.sh.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bundled, notices } from './notices.mjs';

const text = name => `Permission is hereby granted, free of charge, by ${name}, OTHER DEALINGS IN THE SOFTWARE.`;

// `a` is pre-built. It declares `b`, which the application also imports itself, and contains `vendored`, which nothing
// declares.
function fixture(changes = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'notices-'));
  const files = {
    'package-lock.json': JSON.stringify({ packages: { 'node_modules/a': { dependencies: { b: '^1.0.0' } },
      'node_modules/b': {}, 'node_modules/c': {} } }),
    'node_modules/a/package.json': '{"name":"a","version":"1.0.0","license":"MIT"}',
    'node_modules/a/LICENSE': text('a') + ' */',
    'node_modules/a/index.js': '/*! (c) Vendor */run();',
    'node_modules/a/index.js.map': JSON.stringify({ sources: ['../src/a.js', '../node_modules/vendored/index.js', '../node_modules/b/index.js'],
      sourcesContent: ['', '// Copyright Hidden\nrun()', ''] }),
    'node_modules/b/package.json': '{"name":"b","version":"1.0.2","license":"MIT"}',
    'node_modules/b/LICENSE': text('b'),
    'node_modules/b/index.js': 'b();',
    'node_modules/c/package.json': '{"name":"c","version":"1.0.0","license":"ISC"}',
    'node_modules/c/LICENSE': text('c'),
    'node_modules/c/index.js': 'c();',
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

it('takes the other declared dependencies of a pre-built package that imports one', (context) => {
  const run = (changes = {}, more = []) => {
    const { root, chunk } = fixture({ 'licenses/a-1.0.0.txt': null, 'node_modules/a/index.js.map': null, ...changes,
      'package-lock.json': JSON.stringify({ packages: { 'node_modules/a': { dependencies: { b: '^1.0.0', c: '^1.0.0' } }, 'node_modules/b': {}, 'node_modules/c': { dependencies: { d: '^1.0.0' } }, 'node_modules/d': {} } }),
      'node_modules/d/package.json': '{"name":"d","version":"1.0.0","license":"MIT"}', 'node_modules/d/LICENSE': text('d') });
    const b = path.join(root, 'node_modules/b/index.js');
    for (const name of more) chunk.modules[path.join(root, 'node_modules', name, 'index.js')] = { renderedLength: 1 };
    return names(bundled(chunk, id => id === b ? [] : [b], [], root));
  };
  const all = ['a 1.0.0', 'b 1.0.2', 'c 1.0.0', 'd 1.0.0'];
  assert.deepEqual(run(), all);
  // Sources beside the pre-built file say nothing about it; a command line tool explains the dependency.
  assert.deepEqual(run({ 'node_modules/a/src/index.js': "import c from 'c'" }), all);
  const warnings = context.mock.method(console, 'warn', () => {});
  for (const bin of [{ a: 'bin/a' }, './bin/a']) {
    assert.deepEqual(run({ 'node_modules/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', license: 'MIT', bin }),
      'node_modules/a/bin/a': "require('c')" }), all.slice(0, 2));
  }
  // The build says once what it left out, and why, but not of a package that is in the bundle anyway.
  const line = ['Notices of a 1.0.0: not listed, because another script of the package imports them: c (bin/a)'];
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [line]);
  run({ 'node_modules/a/package.json': '{"name":"a","version":"1.0.1","license":"MIT","bin":"bin/a"}', 'node_modules/a/bin/a': "require('c')" }, ['c']);
  assert.equal(warnings.mock.calls.length, 1);
});

const run = (changes) => {
  const { root, chunk, licenses } = fixture(changes);
  notices(licenses, root).generateBundle.call({ getModuleInfo: () => null }, {}, { 'main.js': chunk });
  return chunk.code;
};

it('does not take a NOTICE for a license, and adds it to one', () => {
  const b = { 'node_modules/b/LICENSE': null, 'node_modules/b/NOTICE': 'Attribution of b' };
  const readme = `# b\n\n## License\n\n${text('b')}\n`;
  assert.throws(() => run(b), /No license text for bundled b 1\.0\.2 \(MIT\)/);
  assert.throws(() => run({ ...b, 'node_modules/b/LICENSE': '\n' }), /No license text for bundled b 1\.0\.2 \(MIT\)/);
  for (const [changes, licence] of [[{ 'node_modules/b/README.md': readme }, text('b')],
    [{ 'node_modules/b/LICENSE': text('b') }, text('b')],
    [{ 'licenses/b-1.0.2.txt': `Reviewed\n${'-'.repeat(78)}\nb 1.0.2 (MIT)\nReviewed text of b\n` }, 'Reviewed text of b']]) {
    assert.ok(run({ ...b, ...changes }).includes(`b 1.0.2 (MIT)\n\n${licence}\n\nAttribution of b`), licence);
  }
});

it('refuses a file without the wording of a license, and prefers a reviewed text', () => {
  const link = 'Copyright (C) 2008 B\nLicensed under the MIT license.\nhttp://www.opensource.org/licenses/mit-license.php\n' +
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND';
  for (const fake of ['MIT', 'See README.md', link, '# Icons: Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)']) {
    assert.throws(() => run({ 'node_modules/b/LICENSE': fake }), /No license text for bundled b 1\.0\.2 \(MIT\)/, fake);
    const reviewed = `Reviewed\n${'-'.repeat(78)}\nb 1.0.2 (MIT)\nReviewed text of b\n`;
    const code = run({ 'node_modules/b/LICENSE': fake, 'licenses/b-1.0.2.txt': reviewed });
    assert.ok(code.includes('b 1.0.2 (MIT)\n\nReviewed text of b') && !code.includes('(MIT)\n\n' + fake), fake);
  }
  assert.throws(() => run({ 'node_modules/b/LICENSE': null, 'node_modules/b/license.js': `/* ${text('b')} */` }), /No license text/);
});

it('knows the beginning and the end of each license, however the file wraps them, and refuses one alone', () => {
  for (const [begin, end] of [
    ['Permission to use, copy, modify, and/or distribute this software for any\npurpose', 'IN CONNECTION WITH THE\nUSE OR PERFORMANCE OF THIS SOFTWARE.'], // ISC, 0BSD
    ['* Redistribution and use in source and\n * binary forms, with or without modification', '* EVEN IF ADVISED OF THE POSSIBILITY\n * OF SUCH DAMAGE.'],
    ['This is free and unencumbered\nsoftware', 'OR OTHER DEALINGS IN THE SOFTWARE.'],
    ['Permission is hereby granted, free of charge, to any person obtaining\na copy of the Font Software', 'OTHER DEALINGS IN THE\nFONT SOFTWARE.'], // OFL-1.1
    ['Mozilla Public License Version 2.0\n1.1. "Contributor" owns Covered\nSoftware', 'as\ndefined by the Mozilla Public License, v. 2.0.'],
    ['TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION', 'your accepting any such warranty or additional liability.'],
  ]) {
    const whole = `${begin}\n\n${end}`;
    assert.ok(run({ 'node_modules/b/LICENSE': whole }).includes(whole), begin);
    for (const part of [begin, end]) assert.throws(() => run({ 'node_modules/b/LICENSE': part }), /No license text/, part);
  }
});

it('refuses an export that the review of a package does not cover', () => {
  const build = (used, line = 'Reviewed exports: one,\ntwo.') => {
    const { root, chunk, licenses } = fixture({ 'licenses/b-1.0.2.txt':
      `${line}\n${'-'.repeat(78)}\nb 1.0.2 (MIT)\nReviewed text of b\n` });
    for (const module of Object.values(chunk.modules)) module.renderedExports = used;
    return names(bundled(chunk, () => [], licenses, root));
  };
  assert.ok(build(['two', 'one']).includes('b 1.0.2'));
  assert.throws(() => build(['one', 'three']), /The review of b 1\.0\.2 does not cover three\./);
  assert.throws(() => build([]), /does not cover what the bundle uses/);
  for (const line of ['Reviewed exports: one, two', 'Reviewed exports: one two.', 'Reviewed exports: one, two\nAnother sentence.', 'Reviewed exports:', 'reviewed export: one.']) {
    assert.throws(() => build(['one'], line), /expected "Reviewed exports: a, b\."/, line);
  }
});

it('puts the texts in the module and refuses a package without one', () => {
  const code = run();
  assert.match(code, /^run\(\);\n\/\*! @license\n/);
  assert.equal(code.indexOf('*/'), code.length - 3);
  for (const part of [`a 1.0.0 (MIT)\n\n${text('a')} * /`, 'Text of vendored', '// Copyright Hidden']) assert.ok(code.includes(part), part);
  assert.throws(() => run({ 'node_modules/b/LICENSE': null, 'node_modules/b/README.md': '# b\n\n## License\n\nMIT\n' }), /No license text for bundled b 1\.0\.2 \(MIT\)/);
});
