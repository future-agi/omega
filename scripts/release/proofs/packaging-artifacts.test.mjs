// Run on a built workspace, after bundle.mjs. No network or provider credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, loadDistribution, npmScope } from '../coordinates.mjs';
import { HELD_NAME_WARNING, stageCli, stageLibrary } from '../stage-npm.mjs';
import { lintText } from '../held-text-lint.mjs';

const root = REPO_ROOT;
const out = path.join(root, '.omega', 'packaging-proof');
await mkdir(out, { recursive: true });
const dist = loadDistribution();
// Exercise the actual release decision, not an independently enumerated rehearsal set.
const staged = [await stageCli(dist, { repoRoot: root, version: '0.0.1', outDir: out })];
for (const workspaceName of dist.ship.libraries) staged.push(await stageLibrary(dist, { repoRoot: root, workspaceName, version: '0.0.1', outDir: out }));
const inventory = [];
for (const pkg of staged) {
  const listing = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], { cwd: pkg.stageDir, encoding: 'utf8' }))[0];
  inventory.push({ workspace: pkg.workspace, ...listing });
}
await writeFile(path.join(out, 'pack-inventory.json'), JSON.stringify(inventory, null, 2));

test('PACK614-01: standalone and staged bundles ship full Node and browser third-party notices', async () => {
  for (const dir of [path.join(root, 'packages/cli/dist-bundle'), path.join(out, 'cli')]) {
    const text = await readFile(path.join(dir, 'THIRD-PARTY-NOTICES'), 'utf8');
    for (const name of [/ink@6\./, /react@19\./, /react@18\./, /yoga-layout@3\.2\.1/]) {
      const section = text.split('\n===== ').find((part) => name.test(part.split('\n')[0]));
      assert.ok(section, `missing ${name} attribution`);
      assert.match(section, /Permission is hereby granted, free of charge/);
    }
    assert.match(text, /ink@6\./);
    assert.match(text, /react@19\./);
    assert.match(text, /react@18\./);
    assert.match(text, /Permission is hereby granted, free of charge/);
    assert.match(text, /Copyright.*(?:Vadim|Demedes)/i);
    assert.match(text, /Copyright.*(?:Facebook|Meta)/i);
  }
  const ui = await readFile(path.join(out, 'studio-ui/dist/app/THIRD-PARTY-NOTICES'), 'utf8');
  assert.match(ui, /react@18\./);
  assert.match(ui, /Permission is hereby granted, free of charge/);
  for (const [name, notice] of [['cli', 'THIRD-PARTY-NOTICES'], ['studio-ui', 'dist/app/THIRD-PARTY-NOTICES']]) {
    assert.ok(inventory.find((p) => p.workspace === `@omega/${name}`).files.some((file) => file.path === notice));
  }
});

test('PACK614-02: every packed bin has a Node shebang and executable mode', async () => {
  const failures = [];
  for (const pkg of staged) {
    const manifest = JSON.parse(await readFile(path.join(pkg.stageDir, 'package.json'), 'utf8'));
    const bins = typeof manifest.bin === 'string' ? { [manifest.name]: manifest.bin } : manifest.bin ?? {};
    for (const [name, file] of Object.entries(bins)) {
      const full = path.join(pkg.stageDir, file);
      if (!(await readFile(full, 'utf8')).startsWith('#!/usr/bin/env node\n')) failures.push(`${name}: missing Node shebang`);
      if (((await stat(full)).mode & 0o111) !== 0o111) failures.push(`${name}: not executable`);
      const packed = inventory.find((p) => p.workspace === pkg.workspace).files.find((f) => f.path === file.replace(/^\.\//, ''));
      if (!packed || (packed.mode & 0o111) !== 0o111) failures.push(`${name}: pack mode`);
    }
  }
  assert.deepEqual(failures, []);
});

test('PACK614-03: staged READMEs preserve package-specific limits and release coordinates', async () => {
  for (const name of ['robotics-adapter', 'robotics-ros2-provider', 'realtime-web-provider', 'realtime-telephony-provider']) {
    const source = await readFile(path.join(root, 'packages', name, 'README.md'), 'utf8');
    const readme = await readFile(path.join(out, name, 'README.md'), 'utf8');
    // Retain the source's substantive sections, not only a generated installation paragraph.
    for (const heading of source.match(/^## .+$/gm) ?? []) assert.ok(readme.includes(heading), `${name}: lost ${heading}`);
    assert.match(readme, /experimental|preview/i);
    assert.ok(readme.includes(`${dist.names.npm}-${name}`));
    assert.equal(readme.split(HELD_NAME_WARNING).length, 2, 'exactly one required warning about third-party-held names');
    assert.doesNotMatch(readme.replace(HELD_NAME_WARNING, ''), /private to this workspace|not published to npm|@omega\//);
    assert.ok(inventory.find((p) => p.workspace === `@omega/${name}`).files.some((f) => f.path === 'README.md'));
  }
  assert.match(await readFile(path.join(out, 'robotics-ros2-provider/README.md'), 'utf8'), /rclnodejs/);
  assert.match(await readFile(path.join(out, 'realtime-telephony-provider/README.md'), 'utf8'), /beyond the loopback/);
});

test('PACK614-03: every preserved staged README and manifest passes coordinate lint', async () => {
  for (const pkg of staged) {
    const json = await readFile(path.join(pkg.stageDir, 'package.json'), 'utf8');
    const commands = Object.keys(JSON.parse(json).bin ?? {});
    for (const [file, text] of [['package.json', json], ['README.md', await readFile(path.join(pkg.stageDir, 'README.md'), 'utf8')]]) {
      assert.deepEqual(lintText(file, text, { commands, scope: npmScope(dist) }), [], `${pkg.workspace}/${file}`);
    }
  }
});

test('PACK614-04: packed audit help and ordinary output contain no internal ruling references', async () => {
  const cli = path.join(out, 'cli/omega-launch.cjs');
  const env = { PATH: process.env.PATH, HOME: out, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '', OMEGA_NO_UPDATE_CHECK: '1', OMEGA_FI_TRACING: 'off' };
  const help = execFileSync(cli, ['memory', 'audit-global', '--help'], { encoding: 'utf8', env });
  assert.doesNotMatch(help, /\bruling\s+\d+|\blane\s+[A-Z]+-\d+/i);
  assert.match(help, /multi-tenant/);
  const store = path.join(out, 'empty-memory.json');
  await writeFile(store, JSON.stringify({ records: [], operations: [] }));
  const output = execFileSync(cli, ['memory', 'audit-global', '--tenancy', 'multi-tenant', '--store', store], { encoding: 'utf8', env });
  assert.doesNotMatch(output, /\bruling\s+\d+|\blane\s+[A-Z]+-\d+/i);
});
