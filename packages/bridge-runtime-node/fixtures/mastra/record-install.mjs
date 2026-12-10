import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const directory = process.argv[2];
const hash = async file => createHash('sha256').update(await readFile(join(directory, file))).digest('hex');
const json = async file => JSON.parse(await readFile(join(directory, file), 'utf8'));
const [major, minor] = process.versions.node.split('.').map(Number);
assert.ok(major > 22 || major === 22 && minor >= 18, 'Node >=22.18 required');
assert.equal(await hash('package.json'), 'f44469f014db61d4f4cfc35792572fcda437eb5662c42ac674004824b7aee6f2');
const core = await json('node_modules/@mastra/core/package.json');
const zod = await json('node_modules/zod/package.json');
assert.equal(core.version, '1.83.0'); assert.equal(zod.version, '4.6.7');
assert.equal(await hash('node_modules/@mastra/core/package.json'),
  '54ae158bdec06cb4c015763710f0b4a78700fad47cc318371d0bb6e118fc333f',
  'Installed SDK manifest differs from reviewed official archive');
const lock = await json('package-lock.json');
assert.equal(lock.packages['node_modules/@mastra/core'].version, '1.83.0');
assert.equal(lock.packages['node_modules/zod'].version, '4.6.7');
const sourcePins = JSON.parse(await readFile(new URL('./sdk-source-pins.json', import.meta.url), 'utf8'));
for (const [file, digest] of Object.entries(sourcePins)) {
  assert.equal(await hash(join('node_modules/@mastra/core', file)), digest, 'Installed SDK source differs from reviewed source');
}
const record = {
  schema: 'mastra-private-install/1', node: process.versions.node, sourcePins,
  sdk: core.version, zod: zod.version,
  packageSha256: await hash('package.json'), lockSha256: await hash('package-lock.json'),
  coreManifestSha256: await hash('node_modules/@mastra/core/package.json'),
  zodManifestSha256: await hash('node_modules/zod/package.json'),
  lockProvenance: 'Generated during cloud preparation from authored fixed pins; not upstream or pre-reviewed full lock',
  lifecycleScripts: 'disabled', providerCalls: 'none requested',
};
await writeFile(join(directory, 'INSTALL-RECORD.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ status: 'PREPARED', sdk: record.sdk, zod: record.zod, lockSha256: record.lockSha256 }));
