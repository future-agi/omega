// Offline fresh install of the exact staged tarballs; external packages come only from the frozen workspace install.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from '../coordinates.mjs';

const stage = path.join(REPO_ROOT, '.omega/packaging-proof');
const inventory = JSON.parse(await readFile(path.join(stage, 'pack-inventory.json'), 'utf8'));
const scratch = await mkdtemp(path.join(tmpdir(), 'omega-packed-install-'));
const tarDir = path.join(scratch, 'tarballs');
const project = path.join(scratch, 'project');
await mkdir(tarDir); await mkdir(project);
const env = { PATH: process.env.PATH, HOME: scratch, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '', OMEGA_NO_UPDATE_CHECK: '1', OMEGA_FI_TRACING: 'off', npm_config_cache: path.join(scratch, 'npm-cache') };
const npm = (args, cwd) => execFileSync('npm', args, { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 10 * 1024 * 1024 });
const tarballs = [];
const deps = {};
async function pack(dir) {
  const [packed] = JSON.parse(npm(['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', tarDir], dir));
  const file = path.join(tarDir, packed.filename);
  tarballs.push(file); deps[packed.name] = `file:${file}`;
}
for (const item of inventory) await pack(path.join(stage, item.workspace.slice('@omega/'.length)));
// These are the only external runtime dependencies of the approved package set at this head.
for (const [owner, name] of [['bench', 'yaml'], ['browser-tools-provider', 'playwright'], ['browser-tools-provider', 'playwright-core']]) {
  let req = createRequire(path.join(REPO_ROOT, 'packages', owner, 'package.json'));
  if (name === 'playwright-core') req = createRequire(req.resolve('playwright/package.json'));
  await pack(path.dirname(await realpath(req.resolve(`${name}/package.json`))));
}
await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'omega-packed-install-proof', private: true, type: 'module', dependencies: deps }, null, 2));
// Derive a lock only from immutable local tarballs, then install frozen with npm ci into an empty node_modules.
npm(['install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], project);
npm(['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], project);
const results = [];
for (const [name, notice] of [['cli', 'THIRD-PARTY-NOTICES'], ['studio-ui', 'dist/app/THIRD-PARTY-NOTICES']]) {
  const pkg = inventory.find((item) => item.workspace === `@omega/${name}`);
  assert.equal(await readFile(path.join(project, 'node_modules', pkg.name, notice), 'utf8'), await readFile(path.join(stage, name, notice), 'utf8'));
}
for (const item of inventory) {
  const pkg = JSON.parse(await readFile(path.join(project, 'node_modules', item.name, 'package.json'), 'utf8'));
  for (const [name, target] of Object.entries(pkg.bin ?? {})) {
    const text = await readFile(path.join(project, 'node_modules', item.name, target), 'utf8');
    assert.ok(text.startsWith('#!/usr/bin/env node\n'), `${name}: installed shebang`);
    const output = execFileSync(path.join(project, 'node_modules/.bin', name), ['--help'], { cwd: project, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
    assert.ok(output.length > 0, `${name}: help output`);
    results.push({ package: item.name, bin: name, exit: 0, helpBytes: output.length });
  }
}
await writeFile(path.join(stage, 'install-proof.json'), JSON.stringify({ offline: true, frozen: 'npm ci', packages: inventory.length, results }, null, 2));
console.log(JSON.stringify({ packages: inventory.length, bins: results.length, results }));
