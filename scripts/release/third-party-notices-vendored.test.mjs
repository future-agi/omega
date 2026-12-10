// Omega vendored inside another pnpm workspace (for example vendor/omega in a host repository): the host
// installs the dependencies, so a bundle built from the Omega checkout resolves them from the host's
// node_modules, outside the Omega checkout. Those inputs are third-party code and need their notices.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const LICENSE = 'MIT License\nCopyright Example contributors\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software.\n';

async function vendored(run) {
  // <tmp>/host is a pnpm workspace that vendors Omega at host/vendor/omega; <tmp> itself stands for any directory
  // above the host workspace (a stray ~/node_modules, for example).
  const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'omega-notices-host-')));
  const host = path.join(tmp, 'host');
  const write = (base) => async (file, text) => { await mkdir(path.dirname(path.join(base, file)), { recursive: true }); await writeFile(path.join(base, file), text); };
  const put = write(host);
  const putOuter = write(tmp);
  const repoRoot = path.join(host, 'vendor', 'omega');
  const meta = (...inputs) => ({
    inputs: Object.fromEntries(inputs.map((input) => [input, { bytes: 10 }])),
    outputs: { 'out.js': { inputs: Object.fromEntries(inputs.map((input) => [input, { bytesInOutput: 10 }])) } },
  });
  // Inputs are relative to baseDir, as esbuild writes them for a bundle built from the Omega checkout.
  const from = (file, base = host) => path.relative(repoRoot, path.join(base, file)).split(path.sep).join('/');
  try {
    await put('package.json', JSON.stringify({ name: 'host-workspace', version: '9.9.9', private: true }));
    await put('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n  - "vendor/omega/packages/*"\n');
    await put('vendor/omega/package.json', JSON.stringify({ name: '@future-agi/omega-workspace', private: true }));
    await put('vendor/omega/pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
    await put('vendor/omega/packages/x/package.json', JSON.stringify({ name: '@omega/x', version: '0.0.0' }));
    await put('vendor/omega/packages/x/index.js', 'export const x = 1;');
    await run({ tmp, host, repoRoot, put, putOuter, meta, from });
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

test('a dependency resolved from the host workspace node_modules is noticed, with its full license', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ repoRoot, put, meta, from }) => {
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await put('node_modules/dep/index.js', '/*! Copyright Example contributors */\nexport const d = 1;');
    await put('node_modules/dep/LICENSE', LICENSE);
    const text = await thirdPartyNotices({ metafile: meta(from('node_modules/dep/index.js')), baseDir: repoRoot, repoRoot });
    assert.match(text, /===== dep@1\.0\.0 =====/);
    assert.ok(text.includes(LICENSE));
    assert.match(text, /\/\*! Copyright Example contributors \*\//);
    assert.doesNotMatch(text, /host-workspace/);
  });
});

test('a pnpm store layout in the host workspace is noticed under the real package', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ host, repoRoot, put, meta, from }) => {
    const store = 'node_modules/.pnpm/dep@2.0.0/node_modules/dep';
    await put(`${store}/package.json`, JSON.stringify({ name: 'dep', version: '2.0.0', license: 'MIT' }));
    await put(`${store}/index.js`, 'export const d = 2;');
    await put(`${store}/LICENSE`, LICENSE);
    await symlink(path.join(host, store), path.join(host, 'node_modules', 'dep'), 'dir');
    const text = await thirdPartyNotices({ metafile: meta(from('node_modules/dep/index.js')), baseDir: repoRoot, repoRoot });
    assert.match(text, /===== dep@2\.0\.0 =====/);
    assert.ok(text.includes(LICENSE));
  });
});

test('an Omega workspace package linked through the host node_modules stays first-party', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ host, repoRoot, put, meta, from }) => {
    await mkdir(path.join(host, 'node_modules', '@omega'), { recursive: true });
    await symlink(path.join(repoRoot, 'packages', 'x'), path.join(host, 'node_modules', '@omega', 'x'), 'dir');
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await put('node_modules/dep/index.js', 'export const d = 1;');
    await put('node_modules/dep/LICENSE', LICENSE);
    const text = await thirdPartyNotices({ metafile: meta(from('node_modules/@omega/x/index.js'), from('node_modules/dep/index.js')), baseDir: repoRoot, repoRoot });
    assert.doesNotMatch(text, /@omega\/x/);
    assert.match(text, /===== dep@1\.0\.0 =====/);
  });
});

test('a host dependency without full license text still fails closed', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ repoRoot, put, meta, from }) => {
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await put('node_modules/dep/index.js', 'export const d = 1;');
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('node_modules/dep/index.js')), baseDir: repoRoot, repoRoot }), /missing full license text for dep@1\.0\.0/);
  });
});

test('a loose file in the host node_modules is not attributed to the host package', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ repoRoot, put, meta, from }) => {
    await put('node_modules/loose.js', 'export const l = 1;');
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('node_modules/loose.js')), baseDir: repoRoot, repoRoot }), /bundled input has no owning package/);
  });
});

test('inputs outside the checkout and outside the host workspace node_modules are still refused', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ repoRoot, put, meta, from }) => {
    await put('src/host-only.js', 'export const h = 1;');
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('src/host-only.js')), baseDir: repoRoot, repoRoot }), /bundled input is outside the source tree/);
    // node_modules of a directory that is not an ancestor of the checkout (a sibling) is not admitted.
    await put('sibling/node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await put('sibling/node_modules/dep/index.js', 'export const d = 1;');
    await put('sibling/node_modules/dep/LICENSE', LICENSE);
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('sibling/node_modules/dep/index.js')), baseDir: repoRoot, repoRoot }), /bundled input is outside the source tree/);
  });
});

test('the studio-ui layout: a package link inside the checkout into the host pnpm store, in both input forms', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ host, repoRoot, put, meta }) => {
    const store = 'node_modules/.pnpm/react@18.3.1/node_modules/react';
    await put(`${store}/package.json`, JSON.stringify({ name: 'react', version: '18.3.1', license: 'MIT' }));
    await put(`${store}/index.js`, 'export const r = 1;');
    await put(`${store}/LICENSE`, LICENSE);
    const packageRoot = path.join(repoRoot, 'packages', 'studio-ui');
    await mkdir(path.join(packageRoot, 'node_modules'), { recursive: true });
    await symlink(path.join(host, store), path.join(packageRoot, 'node_modules', 'react'), 'dir');
    // esbuild may report the real path (../../../../node_modules/.pnpm/...) or the link (node_modules/react/...).
    const real = path.relative(packageRoot, path.join(host, store, 'index.js')).split(path.sep).join('/');
    assert.match(real, /^\.\.\/\.\.\/\.\.\/\.\.\/node_modules\/\.pnpm\//);
    for (const input of [real, 'node_modules/react/index.js']) {
      const text = await thirdPartyNotices({ metafile: meta(input), baseDir: packageRoot, repoRoot });
      assert.match(text, /===== react@18\.3\.1 =====/);
      assert.ok(text.includes(LICENSE));
    }
  });
});

test('a host node_modules that links back to the host tree does not admit host sources', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ host, repoRoot, put, meta, from }) => {
    await put('LICENSE', LICENSE);
    await put('src/host-only.js', 'export const h = 1;');
    await symlink(host, path.join(host, 'node_modules'), 'dir');
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('src/host-only.js')), baseDir: repoRoot, repoRoot }), /bundled input is outside the source tree/);
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('node_modules/src/host-only.js')), baseDir: repoRoot, repoRoot }), /bundled input is outside the source tree/);
  });
});

test('a node_modules above the host workspace is never admitted', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ tmp, repoRoot, putOuter, meta, from }) => {
    await putOuter('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await putOuter('node_modules/dep/index.js', 'export const d = 1;');
    await putOuter('node_modules/dep/LICENSE', LICENSE);
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('node_modules/dep/index.js', tmp)), baseDir: repoRoot, repoRoot }), /bundled input is outside the source tree/);
  });
});

test('without an ancestor pnpm workspace, an ancestor node_modules is not admitted (standalone checkout)', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await vendored(async ({ host, repoRoot, put, meta, from }) => {
    await unlink(path.join(host, 'pnpm-workspace.yaml'));
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await put('node_modules/dep/index.js', 'export const d = 1;');
    await put('node_modules/dep/LICENSE', LICENSE);
    await assert.rejects(thirdPartyNotices({ metafile: meta(from('node_modules/dep/index.js')), baseDir: repoRoot, repoRoot }), /bundled input is outside the source tree/);
  });
});
