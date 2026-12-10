import assert from 'node:assert/strict';
import test from 'node:test';
import { publicSubpaths, networkSandbox, assertInventory, MAIN_EXPORTS } from './consumer-smoke.mjs';
import { loadDistribution } from '../coordinates.mjs';

test('smoke enumerates every explicit public export, not just the root', () => {
  assert.deepEqual(publicSubpaths({ exports: { '.': { types: './a.d.ts', import: './a.js' }, './browser': { import: './b.js' }, './blocked': null } }), ['.', './browser']);
  assert.deepEqual(publicSubpaths({ exports: { types: './a.d.ts', import: './a.js' } }), ['.']);
  assert.deepEqual(publicSubpaths({ exports: './a.js' }), ['.']);
  assert.throws(() => publicSubpaths({ exports: { './*': './dist/*.js' } }), /wildcard/);
  assert.throws(() => publicSubpaths({}), /exports/);
});

test('smoke refuses missing and duplicate release packages before installing', () => {
  const dist = loadDistribution();
  const packages = [dist.ship.cli, ...dist.ship.libraries].map((workspace) => ({ workspace }));
  assert.doesNotThrow(() => assertInventory(dist, { packages }));
  assert.throws(() => assertInventory(dist, { packages: packages.slice(1) }), /ship set/);
  assert.throws(() => assertInventory(dist, { packages: [...packages, packages[0]] }), /duplicate/);
  for (const name of dist.ship.libraries) assert.ok(MAIN_EXPORTS[name.slice('@omega/'.length)], `${name} needs a reviewed main-export smoke`);
});

test('no unsandboxed fallback, including on unsupported platforms', () => {
  assert.deepEqual(networkSandbox('darwin'), ['/usr/bin/sandbox-exec', '-p', '(version 1) (allow default) (deny network*)']);
  assert.deepEqual(networkSandbox('linux'), ['unshare', '--user', '--map-root-user', '--net', '--']);
  assert.throws(() => networkSandbox('win32'), /network-deny sandbox/);
});
