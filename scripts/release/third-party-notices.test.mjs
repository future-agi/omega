import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'omega-notices-'));
  const put = async (file, text) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); };
  try {
    await put('package.json', JSON.stringify({ name: 'workspace', private: true }));
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', license: 'MIT' }));
    await put('node_modules/dep/index.js', '/*! Copyright Example contributors */\nexport const x = 1;');
    const meta = { inputs: { 'node_modules/dep/index.js': { bytes: 70 }, 'empty:stub': { bytes: 1 } }, outputs: { 'out.js': { inputs: { 'node_modules/dep/index.js': { bytesInOutput: 20 }, 'empty:stub': { bytesInOutput: 1 } } } } };
    await run({ root, put, meta });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('notices retain full license, nested NOTICE and source copyright; omit externals and unused inputs', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await fixture(async ({ root, put, meta }) => {
    const license = 'MIT License\nCopyright Example contributors\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software.\n';
    await put('node_modules/dep/LICENSE', license);
    await put('node_modules/dep/vendor/NOTICE.txt', 'Additional embedded component attribution.\n');
    meta.inputs['node_modules/not-bundled/index.js'] = { bytes: 10 };
    const text = await thirdPartyNotices({ metafile: meta, baseDir: root, repoRoot: root });
    assert.ok(text.includes(license));
    assert.match(text, /dep@1\.0\.0/);
    assert.match(text, /Additional embedded component attribution/);
    assert.match(text, /\/\*! Copyright Example contributors \*\//);
    assert.doesNotMatch(text, /not-bundled|empty:stub/);
    assert.equal(text, await thirdPartyNotices({ metafile: meta, baseDir: root, repoRoot: root }));
    assert.ok(!text.includes(root), 'notices never expose build paths');
  });
});

test('notices fail closed when a bundled dependency has only an SPDX label or empty legal file', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await fixture(async ({ root, put, meta }) => {
    await assert.rejects(thirdPartyNotices({ metafile: meta, baseDir: root, repoRoot: root }), /license text.*dep@1\.0\.0/i);
    await put('node_modules/dep/LICENSE', '');
    await assert.rejects(thirdPartyNotices({ metafile: meta, baseDir: root, repoRoot: root }), /license text.*dep@1\.0\.0/i);
  });
});

test('the omitted Yoga license is supplied only for the exact pinned package version', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await fixture(async ({ root, put, meta }) => {
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'yoga-layout', version: '3.2.1', license: 'MIT' }));
    const text = await thirdPartyNotices({ metafile: meta, baseDir: root, repoRoot: root });
    assert.match(text, /Copyright \(c\) Facebook, Inc\. and its affiliates\./);
    assert.match(text, /Permission is hereby granted, free of charge/);
    assert.match(text, /042f5013152eb81c1552dec945b88f7b95ca350f\/LICENSE/);
    await put('node_modules/dep/package.json', JSON.stringify({ name: 'yoga-layout', version: '3.2.2', license: 'MIT' }));
    await assert.rejects(thirdPartyNotices({ metafile: meta, baseDir: root, repoRoot: root }), /license text.*yoga-layout@3\.2\.2/);
  });
});

test('all bundles wire the graph-derived notice generator and the notice ships in the CLI file list', async () => {
  const cli = await readFile(new URL('../../packages/cli/scripts/bundle.mjs', import.meta.url), 'utf8');
  const ui = await readFile(new URL('../../packages/studio-ui/build/app-bundle.mjs', import.meta.url), 'utf8');
  assert.match(cli, /thirdPartyNotices\(/);
  assert.match(ui, /thirdPartyNotices\(/);
  assert.match(cli, /'THIRD-PARTY-NOTICES'/);
});
