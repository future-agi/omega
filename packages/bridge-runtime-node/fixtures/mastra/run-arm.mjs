import assert from 'node:assert/strict';
import { run } from 'node:test';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [armRoot, output, dependencyEnv, arm] = process.argv.slice(2);
const here = fileURLToPath(new URL('.', import.meta.url));
const names = [
  'mastra installed-feature assertion',
  'mastra metadata imports without optional SDK',
  'mastra project-local ESM identity aliases subtypes and lookalike rejection',
  'mastra caller history current finite JSON input and ThreadState nonmutation',
  'mastra native stream consumed once with terminal native text and no duplication',
  'mastra contentLane off filters reasoning tool arguments and results',
  'mastra error after native text never produces successful final',
  'mastra finish-error after native text never produces successful final',
  'mastra no-finish after native text never produces successful final',
  'mastra late native onFinish failure never becomes successful final',
  'mastra consumer closure detaches reader and cancels the provider',
  'mastra C1 real discovery child authenticated health and describe',
  'mastra C2 caller replay two turns restart same dataDir and fresh control',
  'mastra C3 native token tool updates final filtering and idle controls',
  'mastra consumer closure aborts native work before another model call',
  'mastra finite deadline aborts native work before another model call',
  'mastra abort control completes normally with final native text',
];
const abortRegressions = [...names.slice(-3, -1), 'mastra consumer closure detaches reader and cancels the provider'];
const pins = {
  'abort.test.mjs': 'f18693721abceb380ba5aef50f44ab07d2ef45aec0338895f1670b0a0eb30810',
  'contract.test.mjs': 'fd69df5fc1dce320d20b7aba928762f7f84cf7e0643ee574fadac82ea6e13aa9',
  'native-model.mjs': '9615a1363ace2ce36df0d372de0edaf851c5ce3f6803616caf10ae758913260e',
};
const protectedPins = {
  'project/src/mastra/agents/weather-agent.ts': '612b713aaefb325c2e576b6f4c46fd052b3ee4f914d79ba87d2931b9bb1fa0ad',
  'project/src/mastra/tools/weather-tool.ts': '5c3afc201d0f59f91ab0b05272f4af21daff479b0b95a97ac3bbaad88ffa6aa9',
  'project/package.json': 'f44469f014db61d4f4cfc35792572fcda437eb5662c42ac674004824b7aee6f2',
  'PROVENANCE.json': '40619024bc1413849ec9552182786545febe06c386b467da178c2a0bfdf6abd1',
};
const hashFile = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const report = { schema: 'mastra-node-arm/1', arm, status: 'SETUP_ERROR', observed: [],
  expectedNames: names, expectedCount: names.length, counts: null, setup: {},
  runtimeImage: 'N/A: direct VM Node child, no container',
  scope: 'real SDK/model-only provider simulation; caller-mediated replay; no native persistence/C4-C8/activation claims' };
let workspace;
try {
  assert.ok(armRoot && output && dependencyEnv && ['base', 'fix'].includes(arm), 'SETUP_ERROR: arguments');
  await mkdir(output, { recursive: false, mode: 0o700 });
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert.ok(major > 22 || major === 22 && minor >= 18, 'SETUP_ERROR: Node >=22.18 required');
  report.setup.node = process.versions.node;
  for (const [file, digest] of Object.entries(pins)) assert.equal(await hashFile(join(here, file)), digest, 'Tests-first source hash mismatch');
  const fixture = join(armRoot, 'packages/bridge-runtime-node/fixtures/mastra');
  for (const [file, digest] of Object.entries(protectedPins)) assert.equal(await hashFile(join(fixture, file)), digest, 'Protected source mismatch');
  const runtimeSource = join(armRoot, 'packages/bridge-runtime-node/src');
  for (const [file, digest] of Object.entries({
    'runtime.mjs': 'db161d6927a94b5855bf4f07768c7a3418f1c56bb3a57d7c3b96c3d0238472a7',
    'registry.mjs': '9a5436951b3ecc215fb4ca0a9b3f43e7667e054a4b40952789360c8c85e9e02f',
  })) assert.equal(await hashFile(join(runtimeSource, file)), digest, 'Released runtime hash mismatch');
  const attestation = JSON.parse(await readFile(join(dependencyEnv, 'INSTALL-RECORD.json'), 'utf8'));
  assert.equal(await hashFile(join(dependencyEnv, 'package-lock.json')), attestation.lockSha256, 'Resolved lock changed after prepare');
  assert.equal(await hashFile(join(dependencyEnv, 'package.json')), protectedPins['project/package.json']);
  const coreManifest = join(dependencyEnv, 'node_modules/@mastra/core/package.json');
  const zodManifest = join(dependencyEnv, 'node_modules/zod/package.json');
  assert.equal(JSON.parse(await readFile(coreManifest, 'utf8')).version, '1.83.0');
  assert.equal(JSON.parse(await readFile(zodManifest, 'utf8')).version, '4.6.7');
  assert.equal(await hashFile(coreManifest), attestation.coreManifestSha256);
  assert.equal(attestation.coreManifestSha256, '54ae158bdec06cb4c015763710f0b4a78700fad47cc318371d0bb6e118fc333f');
  assert.equal(await hashFile(zodManifest), attestation.zodManifestSha256);
  const sdkPins = JSON.parse(await readFile(join(here, 'sdk-source-pins.json'), 'utf8'));
  assert.deepEqual(attestation.sourcePins, sdkPins);
  for (const [file, digest] of Object.entries(sdkPins)) {
    assert.equal(await hashFile(join(dependencyEnv, 'node_modules/@mastra/core', file)), digest, 'Reviewed SDK source changed');
  }
  report.setup.dependencies = attestation;
  workspace = await mkdtemp(join(tmpdir(), 'mastra-direct-proof-'));
  const runtime = join(workspace, 'isolated-runtime');
  const copiedFixture = join(workspace, 'fixture');
  const project = join(copiedFixture, 'project');
  await mkdir(runtime); await mkdir(project, { recursive: true });
  await cp(runtimeSource, join(runtime, 'src'), { recursive: true });
  await writeFile(join(runtime, 'package.json'), '{"type":"module"}\n');
  const require = createRequire(join(runtime, 'package.json'));
  assert.throws(() => require.resolve('@mastra/core/package.json'), { code: 'MODULE_NOT_FOUND' });
  for (const file of Object.keys(protectedPins)) {
    await mkdir(dirname(join(copiedFixture, file)), { recursive: true });
    await cp(join(fixture, file), join(copiedFixture, file));
  }
  await symlink(await realpath(join(dependencyEnv, 'node_modules')), join(project, 'node_modules'), 'dir');
  for (const [file, digest] of Object.entries(protectedPins)) assert.equal(await hashFile(join(copiedFixture, file)), digest);
  const dataDir = join(workspace, 'unit-data'); await mkdir(dataDir, { mode: 0o700 });
  const denials = join(output, 'network-denials.jsonl');
  await writeFile(denials, '', { flag: 'wx', mode: 0o600 });
  Object.assign(process.env, { MASTRA_PROOF_PROJECT: project, MASTRA_PROOF_RUNTIME: runtime,
    MASTRA_PROOF_OUTPUT: output, MASTRA_PROOF_DATA: dataDir, MASTRA_PROOF_DENIALS: denials,
    MASTRA_TELEMETRY_DISABLED: 'true', MASTRA_OFFLINE: 'true' });
  // Import the actual installed ESM SDK under the guard as a setup check. The
  // isolated Node test processes still exercise optional-SDK metadata separately.
  await import('./loopback-guard.mjs');
  const { sdk } = await import('./native-model.mjs');
  await sdk(project);
  report.status = 'RUNNING';
  const events = run({ files: [join(here, 'contract.test.mjs'), join(here, 'child.test.mjs'), join(here, 'abort.test.mjs')],
    concurrency: 1, timeout: 240000, execArgv: ['--import', join(here, 'loopback-guard.mjs')] });
  const raw = join(output, 'node-test-events.raw.jsonl');
  for await (const event of events) {
    // Raw diagnostics retained for classification, never copied into console/summary.
    await appendFile(raw, JSON.stringify(event, (_key, value) => value instanceof Error ?
      { name: value.name, message: value.message, stack: value.stack, code: value.code, cause: value.cause } : value) + '\n', { mode: 0o600 });
    if (['test:pass', 'test:fail'].includes(event.type)) {
      report.observed.push({ name: event.data.name, nesting: event.data.nesting,
        status: event.data.skip ? 'SKIP' : event.type === 'test:pass' ? 'PASS' : 'FAIL' });
    }
  }
  report.counts = Object.fromEntries(['PASS', 'FAIL', 'SKIP'].map(status => [status, report.observed.filter(item => item.status === status).length]));
  report.offlineDenials = (await readFile(denials, 'utf8')).split('\n').filter(Boolean).length;
  assert.equal(report.offlineDenials, 0, 'Offline check failed: process-local network denials recorded');
  if (report.observed.length !== names.length ||
      JSON.stringify(report.observed.map(item => item.name).sort()) !== JSON.stringify([...names].sort())) {
    report.status = 'SETUP_ERROR';
    throw new Error('Empty/missing/unexpected named cases or collection failure');
  }
  report.childCases = [];
  for (const id of ['C1', 'C2', 'C3']) {
    const record = JSON.parse(await readFile(join(output, `${id}.json`), 'utf8'));
    report.childCases.push({ id, status: record.status, reason: record.reason ?? null });
  }
  if (report.childCases.some(item => item.status === 'SETUP_ERROR')) {
    report.status = 'SETUP_ERROR'; throw new Error('Child setup unavailable; classify raw logs separately');
  }
  assert.ok(report.childCases.every(item => item.status === 'PASSED'));
  if (arm === 'base') {
    assert.deepEqual(report.counts, { PASS: 14, FAIL: 3, SKIP: 0 });
    assert.deepEqual(report.observed.filter(item => item.status === 'FAIL').map(item => item.name).sort(),
      [...abortRegressions].sort());
    report.status = 'EXPECTED_RED';
  } else {
    assert.deepEqual(report.counts, { PASS: 17, FAIL: 0, SKIP: 0 });
    report.status = 'PASSED';
  }
  for (const [file, digest] of Object.entries(protectedPins)) {
    assert.equal(await hashFile(join(fixture, file)), digest);
    assert.equal(await hashFile(join(copiedFixture, file)), digest);
  }
} catch {
  if (report.status === 'RUNNING' || ['PASSED', 'EXPECTED_RED'].includes(report.status)) report.status = 'FAILED';
  report.reason = report.status === 'SETUP_ERROR' ? 'SETUP_NOT_COMPLETED_OR_CHILD_UNAVAILABLE' : 'NAMED_CASE_COUNTS_OR_ASSERTION_FAILED';
  process.exitCode = 1;
} finally {
  try { if (workspace) await rm(workspace, { recursive: true, force: true }); }
  catch { report.status = 'FAILED'; report.reason = 'WORKSPACE_CLEANUP_FAILED'; process.exitCode = 1; }
  if (output) {
    await mkdir(output, { recursive: true, mode: 0o700 });
    report.rawArtifacts = [];
    for (const file of (await readdir(output)).filter(name => name.includes('.raw.')).sort()) {
      report.rawArtifacts.push({ path: join(output, file), bytes: (await stat(join(output, file))).size,
        sha256: await hashFile(join(output, file)) });
    }
    report.rawLogClassification = 'PENDING_PARENT_SECURITY_CLASSIFICATION_BEFORE_READING';
    report.acceptanceReview = 'NOT_COMPLETE_UNTIL_RAW_LOG_CLASSIFICATION';
    await writeFile(join(output, 'RESULT.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  console.log(JSON.stringify({ arm, status: report.status, counts: report.counts, offlineDenials: report.offlineDenials ?? null }));
}
