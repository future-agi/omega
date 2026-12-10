// pg-types 2.2.0 and pgpass 1.0.5, inlined with the Postgres run store's pg, ship no LICENSE file. The notices
// generator adds the README's license section of the same published version, pinned by exact version and digest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const PINS = [
  { name: 'pg-types', version: '2.2.0', file: 'licenses/pg-types-2.2.0.LICENSE.txt', section: 'LICENSE.readme-v2.2.0',
    sha256: '2c8a6e1b7782f0ca241792868af742f1c281c9661f59ec36c9acf40381c86645' },
  { name: 'pgpass', version: '1.0.5', file: 'licenses/pgpass-1.0.5.LICENSE.txt', section: 'LICENSE.readme-v1.0.5',
    sha256: '492e56ee92e47d39ca91d60ef75f55b1104678fab8f09838206b61b43136e211' }
];

async function fixture(manifest, run) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'omega-notices-pg-')));
  const put = async (file, text) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); };
  try {
    await put('package.json', JSON.stringify({ name: 'workspace', private: true }));
    await put('node_modules/dep/package.json', JSON.stringify(manifest));
    await put('node_modules/dep/index.js', 'module.exports = 1;\n');
    const meta = { inputs: { 'node_modules/dep/index.js': { bytes: 20 } }, outputs: { 'out.js': { inputs: { 'node_modules/dep/index.js': { bytesInOutput: 10 } } } } };
    await run({ metafile: meta, baseDir: root, repoRoot: root });
  } finally { await rm(root, { recursive: true, force: true }); }
}

for (const pin of PINS) {
  test(`${pin.name}@${pin.version} without a LICENSE file gets its pinned README license text`, async () => {
    const bytes = await readFile(new URL(`./${pin.file}`, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), pin.sha256);
    assert.match(bytes.toString('utf8'), /Permission is hereby granted, free of charge/);
    const { thirdPartyNotices } = await import('./third-party-notices.mjs');
    await fixture({ name: pin.name, version: pin.version, license: 'MIT' }, async (options) => {
      const text = await thirdPartyNotices(options);
      assert.ok(text.includes(`===== ${pin.name}@${pin.version} =====`));
      assert.ok(text.includes(`--- ${pin.section} ---`));
      assert.ok(text.includes(bytes.toString('utf8')));
    });
  });

  test(`another ${pin.name} version must be re-pinned, never given the old text`, async () => {
    const { thirdPartyNotices } = await import('./third-party-notices.mjs');
    await fixture({ name: pin.name, version: '99.0.0', license: 'MIT' }, async (options) => {
      await assert.rejects(thirdPartyNotices(options), /requires re-pin/);
    });
  });
}
