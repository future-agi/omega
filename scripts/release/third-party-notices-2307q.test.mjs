import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const LICENSE = 'MIT License\nCopyright Example contributors\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software.\n';
const HEADER = 'Third-party notices\n\nThe following software is included in this artifact. License and attribution texts\nare reproduced from the installed packages used by the bundle.\n\n';
const COLOR = {
  manifest: { name: 'ansi-styles', version: '6.2.3', license: 'MIT' },
  file: 'licenses/color-convert-3f0e0d4e.LICENSE.txt',
  name: 'LICENSE.color-convert-3f0e0d4e',
  source: 'https://github.com/Qix-/color-convert/blob/3f0e0d4e92e235796ccb17f6e85c72094a651f49/LICENSE',
  sha256: '693866fc419c6f61c8570438ec00659d156ec2b4d4a4d04091711f5f11a365d4',
  mismatch: /Color-convert supplemental license digest mismatch/,
};
const UNICODE = {
  manifest: { name: 'get-east-asian-width', version: '1.6.0', license: 'MIT' },
  file: 'licenses/unicode-license-v3.txt',
  name: 'LICENSE.unicode-v3',
  source: 'https://www.unicode.org/license.txt',
  note: "This package's width data references Unicode Standard Annex #11 and the Unicode Character Database; the package does not record which Unicode version it was generated from, so the current Unicode License is included.",
  sha256: 'e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96',
  mismatch: /Unicode supplemental license digest mismatch/,
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const key = (manifest) => `${manifest.name}@${manifest.version}`;
const supplementPrefix = (pin) => `\n--- ${pin.name} ---\nSource: ${pin.source}\n${pin.note ? `${pin.note}\n` : ''}\n`;
const sectionPrefix = (manifest) => `===== ${key(manifest)} =====\nLicense metadata: MIT\n\n--- LICENSE ---\n${LICENSE}\n`;
const occurrences = (bytes, needle) => {
  let count = 0;
  for (let offset = 0; (offset = bytes.indexOf(needle, offset)) !== -1; offset += needle.length) count++;
  return count;
};
async function pinnedBytes(pin) {
  const bytes = await readFile(new URL(`./${pin.file}`, import.meta.url));
  assert.equal(sha256(bytes), pin.sha256, 'the fixture oracle is the pinned raw upstream bytes');
  return bytes;
}

async function fixture(manifest, run) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'omega-notices-2307q-')));
  const put = async (file, text) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); };
  const meta = { inputs: {}, outputs: { 'out.js': { inputs: {} } } };
  const add = async (dir, entry) => {
    await put(`${dir}/package.json`, JSON.stringify(entry));
    await put(`${dir}/LICENSE`, LICENSE);
    // Synthetic package source is read as text by the generator, never imported or executed.
    await put(`${dir}/index.js`, '// Conversion code taken from color-convert\nexport const x = 1;\n');
    const input = `${dir}/index.js`;
    meta.inputs[input] = { bytes: 70 };
    meta.outputs['out.js'].inputs[input] = { bytesInOutput: 20 };
  };
  try {
    await put('package.json', JSON.stringify({ name: 'workspace', private: true }));
    await add('node_modules/dep', manifest);
    await run({ root, put, add, meta, options: { metafile: meta, baseDir: root, repoRoot: root } });
  } finally { await rm(root, { recursive: true, force: true }); }
}

// Copy only the first-party generator; corrupt/missing-pin controls do not touch checkout files.
async function isolatedGenerator(root, put) {
  await put('generator.mjs', await readFile(new URL('./third-party-notices.mjs', import.meta.url)));
  return import(pathToFileURL(path.join(root, 'generator.mjs')).href);
}

for (const [id, pin] of [['CN001', COLOR], ['CN002', UNICODE]]) {
  test(`${id} ${key(pin.manifest)} emits the exact supplemental name, source, disclosure and raw bytes`, async () => {
    const { thirdPartyNotices } = await import('./third-party-notices.mjs');
    await fixture(pin.manifest, async ({ options }) => {
      const text = await thirdPartyNotices(options);
      assert.equal(occurrences(Buffer.from(text), Buffer.from(supplementPrefix(pin))), 1, 'one correctly framed supplement');
      const bytes = await pinnedBytes(pin);
      const expected = Buffer.concat([Buffer.from(HEADER + sectionPrefix(pin.manifest) + supplementPrefix(pin)), bytes, Buffer.from('\n')]);
      assert.deepEqual(Buffer.from(text, 'utf8'), expected, 'compare the entire rendered notice, including upstream whitespace');
      if (pin === UNICODE) {
        assert.ok(bytes.includes(Buffer.from('Copyright © 1991-2026 Unicode, Inc.', 'utf8')), 'retain the literal U+00A9 UTF-8 bytes');
        assert.equal(occurrences(Buffer.from(text), Buffer.from(UNICODE.note)), 1);
      }
      assert.doesNotMatch(text, /Conversion code taken from/, 'the existing comment-selection regex is unchanged');
      assert.equal(await thirdPartyNotices(options), text, 'deterministic repeated render');
    });
  });
}

for (const [id, manifest] of [
  ['CN003', { ...COLOR.manifest, version: '6.2.4' }],
  ['CN004', { ...UNICODE.manifest, version: '1.6.1' }],
  ['CN013', { ...COLOR.manifest, version: '6.2.4', license: 'Apache-2.0' }],
  ['CN014', { name: UNICODE.manifest.name, version: '1.6.1' }],
]) {
  test(`${id} selected ${key(manifest)} requires re-pin regardless of installed legal text or metadata`, async () => {
    const { thirdPartyNotices } = await import('./third-party-notices.mjs');
    await fixture(manifest, async ({ options }) => {
      await assert.rejects(thirdPartyNotices(options), (error) => {
        assert.ok(error.message.includes(key(manifest)), 'identify the drifted package');
        assert.match(error.message, /re-pin/i, 'explicit developer action, not a missing-license fallback');
        return true;
      });
    });
  });
}

test('CN005 Yoga standalone and mixed-package section bytes remain unchanged', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await fixture({ name: 'yoga-layout', version: '3.2.1', license: 'MIT' }, async ({ root, add, options }) => {
    await rm(path.join(root, 'node_modules/dep/LICENSE'));
    const yoga = await readFile(new URL('./licenses/yoga-layout-3.2.1.LICENSE.txt', import.meta.url));
    assert.equal(sha256(yoga), '52412d7bc7ce4157ea628bbaacb8829e0a9cb3c58f57f99176126bc8cf2bfc85');
    const section = Buffer.concat([Buffer.from('===== yoga-layout@3.2.1 =====\nLicense metadata: MIT\n\n--- LICENSE.upstream-v3.2.1 ---\nSource: https://github.com/facebook/yoga/blob/042f5013152eb81c1552dec945b88f7b95ca350f/LICENSE\n\n'), yoga, Buffer.from('\n')]);
    assert.deepEqual(Buffer.from(await thirdPartyNotices(options)), Buffer.concat([Buffer.from(HEADER), section]));
    await add('node_modules/ansi', COLOR.manifest);
    await add('node_modules/width', UNICODE.manifest);
    const mixed = Buffer.from(await thirdPartyNotices(options));
    const start = mixed.indexOf(Buffer.from('===== yoga-layout@3.2.1 ====='));
    assert.ok(start >= 0);
    assert.deepEqual(mixed.subarray(start), section);
  });
});

test('CN006 both pinned texts appear exactly once despite repeated graph inputs and outputs', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await fixture(COLOR.manifest, async ({ put, add, meta, options }) => {
    await add('node_modules/width', UNICODE.manifest);
    for (const dir of ['node_modules/dep', 'node_modules/width']) {
      await put(`${dir}/extra.js`, 'export const extra = 1;\n');
      meta.inputs[`${dir}/extra.js`] = { bytes: 24 };
      meta.outputs['out.js'].inputs[`${dir}/extra.js`] = { bytesInOutput: 12 };
    }
    meta.outputs['second.js'] = { inputs: { ...meta.outputs['out.js'].inputs } };
    const text = await thirdPartyNotices(options);
    assert.ok(text.includes(`--- ${COLOR.name} ---`) && text.includes(`--- ${UNICODE.name} ---`));
    const rendered = Buffer.from(text);
    const expectedSections = [];
    for (const pin of [COLOR, UNICODE]) {
      const bytes = await pinnedBytes(pin);
      assert.equal(occurrences(rendered, bytes), 1, `${pin.name} full text occurs once`);
      assert.equal(occurrences(rendered, Buffer.from(`--- ${pin.name} ---`)), 1);
      expectedSections.push(Buffer.concat([Buffer.from(sectionPrefix(pin.manifest) + supplementPrefix(pin)), bytes]));
    }
    assert.deepEqual(rendered, Buffer.concat([Buffer.from(HEADER), expectedSections[0], Buffer.from('\n\n'), expectedSections[1], Buffer.from('\n')]));
  });
});

test('CN007 unrelated package output and retained copyright comment remain byte-identical', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  const manifest = { name: 'unrelated', version: '1.0.0', license: 'MIT' };
  await fixture(manifest, async ({ put, options }) => {
    const comment = '/*! Copyright Example contributors */';
    await put('node_modules/dep/index.js', `${comment}\nexport const x = 1;\n`);
    const expected = `${HEADER}${sectionPrefix(manifest)}\n--- Bundled source attribution ---\n${comment}\n`;
    assert.deepEqual(Buffer.from(await thirdPartyNotices(options)), Buffer.from(expected));
  });
});

test('CN008 unselected drifted packages require neither re-pin nor supplemental files', async () => {
  const { thirdPartyNotices } = await import('./third-party-notices.mjs');
  await fixture({ ...COLOR.manifest, version: '6.2.4' }, async ({ add, meta, options }) => {
    await add('node_modules/width', { ...UNICODE.manifest, version: '1.6.1' });
    for (const input of Object.values(meta.outputs['out.js'].inputs)) input.bytesInOutput = 0;
    assert.equal(await thirdPartyNotices(options), `${HEADER}\n`);
  });
});

for (const [id, pin] of [['CN009', COLOR], ['CN010', UNICODE]]) {
  test(`${id} ${pin.name} digest mismatch fails closed despite a populated installed license`, async () => {
    await fixture(pin.manifest, async ({ root, put, options }) => {
      await put(pin.file, Buffer.from(LICENSE));
      const { thirdPartyNotices } = await isolatedGenerator(root, put);
      await assert.rejects(thirdPartyNotices(options), pin.mismatch);
    });
  });
}

for (const [id, pin] of [['CN011', COLOR], ['CN012', UNICODE]]) {
  test(`${id} missing ${pin.name} fails closed despite a populated installed license`, async () => {
    await fixture(pin.manifest, async ({ root, put, options }) => {
      const { thirdPartyNotices } = await isolatedGenerator(root, put);
      await assert.rejects(thirdPartyNotices(options), (error) => {
        assert.equal(error.code, 'ENOENT');
        assert.ok(error.path.endsWith(pin.file));
        return true;
      });
    });
  });
}
