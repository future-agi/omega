import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { namedModules } from '../../../scripts/lib/module-specifiers.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = resolve(packageRoot, '../..');
const serverSpecifier = '@omega/agent-server/deploy-client';
const localSpecifier = './deploy-client/client.js';
const leafNames = [
  'client.js', 'control-plane.js', 'protocol.js', 'region.js',
  'client.d.ts', 'control-plane.d.ts', 'protocol.d.ts', 'region.d.ts', 'bundle.d.ts',
];
const sourceFacade = `// Reuse only the project control-plane client; never load the agent-server root barrel.
export { DeploymentClient, DeploymentClientError, regionalBaseUrl } from "@omega/agent-server/deploy-client";
export type {
  DeploymentClientOptions, DeploymentCreateInput, DeploymentControlPlane,
  DeploymentSummary, DeploymentDetail, DeploymentRevision, DeploymentRevisionStatus,
  DeploymentRevisions, DeploymentOperation, DeploymentHealth, DeploymentHealthReport,
  DeploymentDeleteReceipt, DeploymentTokenRotation, DeploymentLogSource,
  DeploymentLogOptions, DeploymentLogLine, DeploymentLogEnd, DeploymentLogEvent,
  DeploymentChangeOptions, DeploymentRollbackOptions, DeploymentRotateTokenOptions,
  DeploymentClientErrorCode, DeploymentClientErrorDetails
} from "@omega/agent-server/deploy-client";
`;
const compilerFiles = {
  'deployments.js': `export { DeploymentClient, DeploymentClientError } from "${serverSpecifier}";\nexport const other = "${serverSpecifier}-extra";\n`,
  'deployments.d.ts': `export { DeploymentClient, DeploymentClientError } from '${serverSpecifier}';\nexport type { DeploymentClientOptions } from "${serverSpecifier}";\nexport type Other = typeof import("${serverSpecifier}/extra");\n`,
  'index.js': `// Leave this unrelated mention alone: ${serverSpecifier}\nexport * from './deployments.js';\n`,
};

// Assert inside each behavioral case, before reading or executing product code.
function requireBuilder() {
  const builder = join(packageRoot, 'scripts/build.mjs');
  assert.ok(existsSync(builder), 'Missing product: scripts/build.mjs must exist before this case can pass');
  assert.ok(lstatSync(builder).isFile(), 'The build entry must be a regular file');
  return builder;
}

async function put(root, name, contents) {
  const target = join(root, name);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, contents, { flag: 'wx' });
  return target;
}

async function snapshot(root, excluded = new Set()) {
  const entries = {};
  async function visit(directory, prefix = '') {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const target = join(directory, entry.name);
      if (excluded.has(target)) continue;
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) entries[name] = { link: await readlink(target) };
      else if (entry.isDirectory()) {
        entries[name] = { directory: true };
        await visit(target, `${name}/`);
      } else {
        assert.ok(entry.isFile(), `Unexpected special file in fixture: ${name}`);
        entries[name] = (await readFile(target)).toString('base64');
      }
    }
  }
  await visit(root);
  return entries;
}

async function fixture(t, options = {}) {
  const builder = requireBuilder();
  const parent = join(repoRoot, '.omega/sdk-build-tests');
  await mkdir(parent, { recursive: true });
  const sandbox = await mkdtemp(join(parent, 'case-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'repo/packages/sdk');
  const server = join(sandbox, 'repo/packages/agent-server');
  const canonical = join(server, 'dist/deploy');
  const cwd = join(sandbox, 'foreign/packages/sdk');
  const bin = join(sandbox, 'bin');
  const stage = join(root, `.dist-staging-${process.pid}`);
  const script = join(root, 'scripts/build.mjs');
  const invocation = join(bin, 'invocation.json');
  const evaluated = join(sandbox, 'evaluated.txt');
  await mkdir(dirname(script), { recursive: true });
  await copyFile(builder, script);
  await put(root, 'package.json', JSON.stringify({ name: '@omega/sdk', type: 'module' }));
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'dist' } }));
  await put(root, 'src/deployments.ts', sourceFacade);
  await put(root, 'dist/deployments.js', 'export const previous = true;\n');
  await put(root, 'dist/keep.txt', 'previous published bytes\n');
  await put(stage, 'keep.txt', 'existing staged bytes\n');

  const trap = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(evaluated)}, 'unexpected evaluation');\nthrow new Error('Fixture content must be copied, never evaluated');\n`;
  await put(server, 'package.json', JSON.stringify({
    name: '@omega/agent-server', type: 'module',
    exports: { '.': './dist/index.js', './deploy-client': './dist/deploy/client.js' },
  }));
  await put(server, 'dist/index.js', trap);
  await put(server, 'src/deploy/client.ts', trap);
  await put(server, 'dist/deploy/client.js.map', '{"version":3}\n');
  await put(server, 'dist/deploy/not-a-leaf.js', trap);
  await put(server, 'dist/studio/asset.js', trap);
  await put(server, 'dist/native_bridge/asset.bin', Buffer.from([0, 1, 255]));
  await put(sandbox, 'repo/packages/studio-adapter-bridge/dist/node_runtime/runtime.mjs', trap);
  // Package resolution is available, but using it would execute the trap.
  await mkdir(join(root, 'node_modules/@omega'), { recursive: true });
  await symlink(server, join(root, 'node_modules/@omega/agent-server'), 'dir');
  await put(cwd, 'package.json', JSON.stringify({ name: 'foreign-package', type: 'module' }));
  await put(cwd, 'src/deployments.ts', 'foreign source must not change\n');
  for (const name of leafNames) {
    const contents = name.endsWith('.js')
      ? `// Canonical ${name}: café\r\n${trap}`
      : `// Canonical ${name}\r\nexport interface Fixture { readonly label: "${name}" }\r\n`;
    await put(canonical, name, contents);
    await put(sandbox, `foreign/packages/agent-server/dist/deploy/${name}`, `wrong cwd: ${name}\n`);
  }

  await put(bin, 'compiler.json', JSON.stringify({
    files: options.files ?? compilerFiles,
    status: options.status ?? 0,
  }));
  const compiler = await put(bin, 'compiler.cjs', `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const configuration = JSON.parse(fs.readFileSync(path.join(__dirname, 'compiler.json'), 'utf8'));
const args = process.argv.slice(2);
const outputIndex = args.indexOf('--outDir');
const output = outputIndex < 0 ? undefined : args[outputIndex + 1];
fs.writeFileSync(path.join(__dirname, 'invocation.json'), JSON.stringify({
  args, cwd: process.cwd(), before: output && fs.existsSync(output) ? fs.readdirSync(output).sort() : null,
}), { flag: 'wx' });
if (!output) process.exit(97);
for (const [name, contents] of Object.entries(configuration.files)) {
  fs.writeFileSync(path.join(output, name), contents);
}
process.exit(configuration.status);
`);
  await chmod(compiler, 0o755);
  await put(root, 'node_modules/typescript/package.json', JSON.stringify({ name: 'typescript', version: '0.0.0' }));
  await put(root, 'node_modules/typescript/bin/tsc.js', `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, [${JSON.stringify(compiler)}, ...process.argv.slice(2)], {
  cwd: process.cwd(), env: process.env, stdio: 'inherit',
});
process.exit(result.status ?? 1);
`);
  await symlink(compiler, join(bin, 'tsc'));
  await symlink(process.execPath, join(bin, 'node'));
  return { sandbox, root, server, canonical, cwd, bin, stage, script, invocation, evaluated };
}

async function build(installation, args = ['--outDir', installation.stage]) {
  const excluded = new Set([installation.stage, installation.invocation]);
  const before = await snapshot(installation.sandbox, excluded);
  const result = spawnSync(process.execPath, [installation.script, ...args], {
    cwd: installation.cwd,
    // Only fixture tools are visible; do not inherit credentials or Node preloads.
    env: { HOME: installation.cwd, PATH: installation.bin },
    encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, `Build process could not complete: ${result.error?.message}`);
  assert.equal(result.signal, null, `Build process was terminated: ${result.signal}`);
  assert.equal(typeof result.status, 'number', 'Build must report an exit status');
  assert.deepEqual(await snapshot(installation.sandbox, excluded), before,
    'Only staging and the fake compiler invocation record may change');
  return result;
}

function succeeded(result) {
  assert.equal(result.status, 0, `Build exited ${result.status}\n${result.stderr}\n${result.stdout}`);
}

function rejected(result) {
  assert.notEqual(result.status, 0, `Build unexpectedly succeeded\n${result.stderr}\n${result.stdout}`);
}

async function assertCompiler(installation) {
  assert.ok(existsSync(installation.invocation), 'The compiler must run');
  assert.deepEqual(JSON.parse(await readFile(installation.invocation, 'utf8')), {
    args: ['-p', 'tsconfig.json', '--outDir', installation.stage],
    cwd: installation.root,
    before: ['keep.txt'],
  }, 'Compile in the script-owned SDK package before copying or rewriting');
}

function rewritten(contents) {
  return contents
    .replaceAll(`"${serverSpecifier}"`, `"${localSpecifier}"`)
    .replaceAll(`'${serverSpecifier}'`, `'${localSpecifier}'`);
}

test('SDK production dependencies contain only core and studio protocol', async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.dependencies, {
    '@omega/core': 'workspace:*',
    '@omega/studio-protocol': 'workspace:*',
  });
  for (const field of ['optionalDependencies', 'peerDependencies']) {
    assert.equal(Object.hasOwn(manifest[field] ?? {}, '@omega/agent-server'), false,
      `${field} must not restore the server production edge`);
  }
});

test('SDK keeps the canonical server as a build and source-test dependency', async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.devDependencies?.['@omega/agent-server'], 'workspace:*');
});

test('SDK builds the client leaf inside the existing staged publishing wrapper', async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts?.build,
    'node ../../scripts/build-package-dist.mjs node scripts/build.mjs');
});

test('SDK source facade keeps the canonical client exports unchanged', async () => {
  assert.equal(await readFile(join(packageRoot, 'src/deployments.ts'), 'utf8'), sourceFacade);
});

// Every relative module a file names, found in TypeScript's syntax tree (static import and export-from in any
// form, side-effect imports, and import() calls or types with or without a second argument). A specifier is type-only
// when the statement it belongs to starts with `import type` or `export type`.
function relativeImports(text) {
  const found = [];
  for (const { specifier, start: quoted } of namedModules(text, 'module.ts')) {
    const match = /^\.\/([\w.-]+?)\.js$/.exec(specifier);
    if (match === null) continue;
    const before = text.slice(0, quoted - 1);
    const start = Math.max(before.lastIndexOf('import'), before.lastIndexOf('export'));
    const typeOnly = start >= 0 && /^(?:import|export)\s+type\s/.test(text.slice(start)) && !/\bimport\s*\(\s*$/.test(before);
    found.push({ module: match[1], typeOnly });
  }
  return found;
}

test('the import scan finds every form the staging guards rely on', () => {
  const probe = 'export {\n  helper\n} from \'./helper.js\'\nimport type { T } from "./t.js";\nimport "./side.js";\n' +
    'export * from "./all.js";\nimport { a } from "node:fs";\nexport { named as "public-name" } from "./named.js";\n' +
    'export type Late = import("./late.js", { with: { "resolution-mode": "import" } }).Late;\n' +
    'const lazy = await import("./lazy.js");\n';
  assert.deepEqual(relativeImports(probe).map(({ module, typeOnly }) => `${typeOnly ? 'type:' : ''}${module}`).sort(),
    ['all', 'helper', 'late', 'lazy', 'named', 'side', 'type:t']);
});

async function importing(installation, name, line) {
  const file = join(installation.canonical, name);
  await writeFile(file, `${line}\n${await readFile(file, 'utf8')}`);
}

test('build copies the import closure: client.js reaching events and runs stages both, code and declarations', async t => {
  const installation = await fixture(t);
  await importing(installation, 'client.js', 'import { parse } from "./deployment-runs.js";');
  await importing(installation, 'client.d.ts', 'import type { Runs } from "./deployment-runs.js";');
  await put(installation.canonical, 'deployment-runs.js', 'import { ok } from "./deployment-events.js";\nexport const parse = ok;\n');
  await put(installation.canonical, 'deployment-runs.d.ts', 'import type { Events } from "./deployment-events.js";\nexport interface Runs { events: Events }\n');
  await put(installation.canonical, 'deployment-events.js', 'export const ok = true;\n');
  await put(installation.canonical, 'deployment-events.d.ts', 'export interface Events { ok: true }\n');
  await put(installation.canonical, 'unrelated.js', 'export const unrelated = true;\n');
  succeeded(await build(installation));
  const copied = Object.keys(await snapshot(join(installation.stage, 'deploy-client'))).sort();
  assert.deepEqual(copied, [...leafNames, 'deployment-runs.js', 'deployment-runs.d.ts', 'deployment-events.js', 'deployment-events.d.ts'].sort());
});

test('a declaration-only import stages the declaration and not the code', async t => {
  const installation = await fixture(t);
  await importing(installation, 'client.d.ts', 'import type { Shape } from "./shape.js";');
  await put(installation.canonical, 'shape.d.ts', 'export interface Shape { a: 1 }\n');
  succeeded(await build(installation));
  assert.ok(existsSync(join(installation.stage, 'deploy-client/shape.d.ts')));
  assert.equal(existsSync(join(installation.stage, 'deploy-client/shape.js')), false);
});

for (const [label, specifier] of [['outside the deploy directory', '../studio/asset.js'], ['in a subdirectory', './nested/asset.js'], ['to a non-js file', './data.json']]) {
  test(`build refuses a staged leaf importing ${label}`, async t => {
    const installation = await fixture(t);
    await importing(installation, 'client.js', `import "${specifier}";`);
    rejected(await build(installation));
    await assertCompiler(installation);
  });
}

test('build refuses a staged leaf importing a module that does not exist', async t => {
  const installation = await fixture(t);
  await importing(installation, 'client.js', 'import "./missing.js";');
  rejected(await build(installation));
  await assertCompiler(installation);
});

test('build compiles first, copies only the canonical leaves, and rewrites only staged facades', async t => {
  const installation = await fixture(t);
  succeeded(await build(installation));
  await assertCompiler(installation);
  assert.deepEqual(Object.keys(await snapshot(installation.stage)).sort(), [
    'keep.txt', 'index.js', 'deployments.js', 'deployments.d.ts', 'deploy-client',
    ...leafNames.map(name => `deploy-client/${name}`),
  ].sort());
  for (const name of leafNames) {
    const target = join(installation.stage, 'deploy-client', name);
    assert.ok(lstatSync(target).isFile(), `Copied leaf must be a regular file: ${name}`);
    assert.deepEqual(await readFile(target), await readFile(join(installation.canonical, name)), name);
  }
  for (const name of ['deployments.js', 'deployments.d.ts']) {
    assert.equal(await readFile(join(installation.stage, name), 'utf8'), rewritten(compilerFiles[name]), name);
  }
  assert.equal(await readFile(join(installation.stage, 'index.js'), 'utf8'), compilerFiles['index.js']);
  assert.equal(await readFile(join(installation.stage, 'keep.txt'), 'utf8'), 'existing staged bytes\n');
  assert.equal(existsSync(installation.evaluated), false, 'Neither package roots nor copied source may execute');
});

for (const name of leafNames) {
  test(`build refuses a missing canonical ${name}`, async t => {
    const installation = await fixture(t);
    await rm(join(installation.canonical, name));
    rejected(await build(installation));
    await assertCompiler(installation);
  });

  test(`build refuses a symlinked canonical ${name}`, async t => {
    const installation = await fixture(t);
    const source = join(installation.canonical, name);
    const target = await put(installation.sandbox, `external/${name}`, await readFile(source));
    await rm(source);
    await symlink(target, source);
    rejected(await build(installation));
    await assertCompiler(installation);
  });
}

for (const directory of ['deploy', 'dist', 'agent-server']) {
  test(`build refuses a symlinked canonical ${directory} directory`, async t => {
    const installation = await fixture(t);
    const source = directory === 'deploy' ? installation.canonical
      : directory === 'dist' ? join(installation.server, 'dist') : installation.server;
    const target = join(installation.sandbox, 'external-source');
    await rename(source, target);
    await symlink(target, source, 'dir');
    rejected(await build(installation));
    await assertCompiler(installation);
  });
}

const invalidOutputs = [
  ['missing arguments', async () => []],
  ['missing output value', async () => ['--outDir']],
  ['empty output value', async () => ['--outDir', '']],
  ['relative staging path', async installation => ['--outDir', `.dist-staging-${process.pid}`]],
  ['package root', async installation => ['--outDir', installation.root]],
  ['published dist', async installation => ['--outDir', join(installation.root, 'dist')]],
  ['directory without the staging prefix', async installation => {
    const output = join(installation.root, 'staging');
    await mkdir(output);
    return ['--outDir', output];
  }],
  ['staging outside the SDK', async installation => {
    const output = join(installation.sandbox, `.dist-staging-${process.pid}`);
    await mkdir(output);
    return ['--outDir', output];
  }],
  ['nested staging directory', async installation => {
    const output = join(installation.root, 'nested', `.dist-staging-${process.pid}`);
    await mkdir(output, { recursive: true });
    return ['--outDir', output];
  }],
  ['nonexistent staging directory', async installation => ['--outDir', join(installation.root, '.dist-staging-999999')]],
  ['regular file named as staging', async installation => {
    const output = await put(installation.root, '.dist-staging-999998', 'not a directory\n');
    return ['--outDir', output];
  }],
  ['staging symlink within the SDK', async installation => {
    const target = join(installation.root, '.dist-staging-999997');
    await rename(installation.stage, target);
    await symlink(target, installation.stage, 'dir');
    return ['--outDir', installation.stage];
  }],
  ['staging symlink outside the SDK', async installation => {
    const target = join(installation.sandbox, 'external-staging');
    await rename(installation.stage, target);
    await symlink(target, installation.stage, 'dir');
    return ['--outDir', installation.stage];
  }],
];

for (const [label, argumentsFor] of invalidOutputs) {
  test(`build refuses ${label} before invoking the compiler`, async t => {
    const installation = await fixture(t);
    const args = await argumentsFor(installation);
    const before = await snapshot(installation.stage);
    rejected(await build(installation, args));
    assert.equal(existsSync(installation.invocation), false, 'Invalid destinations must not invoke tsc');
    assert.deepEqual(await snapshot(installation.stage), before, 'Invalid destinations must not alter staging');
  });
}

test('compiler failure propagates without copying or rewriting even when a canonical file is missing', async t => {
  const installation = await fixture(t, { status: 23 });
  await rm(join(installation.canonical, 'bundle.d.ts'));
  const result = await build(installation);
  assert.equal(result.status, 23, `Preserve the compiler exit status\n${result.stderr}\n${result.stdout}`);
  await assertCompiler(installation);
  assert.deepEqual(Object.keys(await snapshot(installation.stage)).sort(), ['keep.txt', ...Object.keys(compilerFiles)].sort());
  for (const [name, contents] of Object.entries(compilerFiles)) {
    assert.equal(await readFile(join(installation.stage, name), 'utf8'), contents, name);
  }
  assert.equal(await readFile(join(installation.stage, 'keep.txt'), 'utf8'), 'existing staged bytes\n');
});

for (const name of ['deployments.js', 'deployments.d.ts']) {
  test(`build refuses ${name} without the exact server specifier`, async t => {
    const files = { ...compilerFiles, [name]: `export * from "${serverSpecifier}-extra";\n` };
    const installation = await fixture(t, { files });
    rejected(await build(installation));
    await assertCompiler(installation);
  });

  test(`build refuses an absent compiler-produced ${name}`, async t => {
    const files = { ...compilerFiles };
    delete files[name];
    const installation = await fixture(t, { files });
    rejected(await build(installation));
    await assertCompiler(installation);
  });
}
