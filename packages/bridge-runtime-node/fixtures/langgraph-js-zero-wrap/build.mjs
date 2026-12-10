// Cloud prepare/image-build only. Never a runtime loader or SDK bundle.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform, version } from 'esbuild';

const root = dirname(fileURLToPath(import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => readFile(join(root, name));
assert.equal(version, '0.28.2');
const source = await read('source/agent.ts');
const definition = await read('source/upstream-definition.txt');
assert.equal(sha(source), 'bcd301ec79fe66a0b4b0745797409056aad6073da2226659161add67148b65af');
assert.equal(sha(definition), 'de435c4042018908ea639fdb3908d6c25e5147daaa3b3edb29bb720587d7d6f4');
assert.equal(source.toString(), definition.toString() + 'export { agent };\n');
const { code, warnings } = await transform(source.toString(), {
  loader: 'ts', format: 'esm', target: 'node22', sourcemap: false,
  legalComments: 'none', sourcefile: 'source/agent.ts',
});
assert.equal(warnings.length, 0);
// transform (not bundle) preserves real external SDK imports and class identity.
const dependencies = JSON.parse(await read('package.json')).dependencies;
const lockBytes = await read('package-lock.json');
const lock = JSON.parse(lockBytes);
const inventory = [];
for (const [location, item] of Object.entries(lock.packages ?? {})) {
  if (!location || item.link) continue;
  try {
    const installed = JSON.parse(await read(join(location, 'package.json')));
    inventory.push({ location, name: installed.name, version: installed.version, integrity: item.integrity ?? null });
  } catch (error) {
    // npm omits platform-specific optional packages; record that explicitly.
    if (error.code !== 'ENOENT' || !item.optional) throw error;
    inventory.push({ location, version: item.version, installed: false, optional: true, integrity: item.integrity ?? null });
  }
}
inventory.sort((a, b) => a.location.localeCompare(b.location));
const sdkVersions = {};
for (const [name, pinned] of Object.entries(dependencies)) {
  const installed = JSON.parse(await read(join('node_modules', name, 'package.json')));
  assert.equal(installed.version, pinned);
  sdkVersions[name] = installed.version;
}
await mkdir(join(root, 'project')); // Refuse stale builds; no overwrite or source rewrite.
await writeFile(join(root, 'project/agent.mjs'), code, { flag: 'wx' });
await writeFile(join(root, 'project/package.json'), '{"type":"module","private":true}\n', { flag: 'wx' });
const record = {
  label: 'TypeScript project compiled with esbuild@0.28.2; no vanilla-Node claim for uncompiled TS',
  node: process.versions.node, sdkVersions, inventory,
  lockSha256: sha(lockBytes), sourceBeforeSha256: sha(source),
  sourceAfterSha256: sha(await read('source/agent.ts')),
  definitionSha256: sha(definition), compiledArtifact: 'project/agent.mjs',
  compiledArtifactSha256: sha(code), compiler: 'esbuild@0.28.2', bundled: false,
};
assert.equal(record.sourceBeforeSha256, record.sourceAfterSha256);
await writeFile(join(root, 'BUILD-RECORD.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(JSON.stringify({ kind: 'fixture-build', ...record }) + '\n');
