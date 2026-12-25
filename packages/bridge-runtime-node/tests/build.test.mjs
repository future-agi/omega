import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = resolve(packageRoot, '../..');
const fixtureManifest = {
  name: '@omega/bridge-runtime-node', version: '0.0.1', private: true, type: 'module',
  exports: { '.': './dist/registry.mjs', './runtime': './dist/runtime.mjs' },
};
const basicSources = {
  'registry.mjs': 'export const registry = "fixture registry";\n',
  'runtime.mjs': 'export const runtime = "fixture runtime";\n',
};

// Called inside every test, before copying or executing any product code.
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

async function fixture(t, builder, sources = basicSources) {
  const parent = join(repoRoot, '.omega/node-bridge-build-tests');
  await mkdir(parent, { recursive: true });
  const sandbox = await mkdtemp(join(parent, 'case-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'package');
  const cwd = join(sandbox, 'foreign');
  const script = join(root, 'scripts/build.mjs');
  await mkdir(dirname(script), { recursive: true });
  await mkdir(cwd);
  await put(root, 'package.json', JSON.stringify(fixtureManifest));
  await copyFile(builder, script);
  for (const [name, contents] of Object.entries(sources)) await put(root, `src/${name}`, contents);
  return { sandbox, root, cwd, script };
}

function node(args, cwd) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    // No inherited credentials, preloads, TypeScript hooks, or framework SDKs.
    env: { HOME: cwd, PATH: '/usr/bin:/bin' },
    encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, `Node process could not complete: ${result.error?.message}`);
  assert.equal(result.signal, null, `Node process was terminated: ${result.signal}`);
  assert.equal(typeof result.status, 'number', 'Node must report an exit status');
  return result;
}

function succeeded(result) {
  assert.equal(result.status, 0, `Node exited ${result.status}\n${result.stderr}\n${result.stdout}`);
  return result;
}

function build(installation) {
  // The product entry receives no arguments and must locate its own package.
  return node([installation.script], installation.cwd);
}

async function snapshot(root) {
  const entries = {};
  async function visit(directory, prefix = '') {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + entry.name;
      const target = join(directory, entry.name);
      if (entry.isSymbolicLink()) entries[name] = { link: await readlink(target) };
      else if (entry.isDirectory()) await visit(target, `${name}/`);
      else {
        assert.ok(entry.isFile(), `Unexpected special file in fixture: ${name}`);
        entries[name] = (await readFile(target)).toString('base64');
      }
    }
  }
  await visit(root);
  return entries;
}

async function assertJavaScriptTree(root, expected) {
  const tree = await snapshot(root);
  assert.deepEqual(Object.keys(tree).sort(), [...expected].sort());
  for (const [name, contents] of Object.entries(tree)) {
    assert.equal(typeof contents, 'string', `Output must not contain symlinks: ${name}`);
    assert.match(name, /\.(?:mjs|cjs|js)$/);
    assert.doesNotMatch(name, /\.d\.(?:mjs|cjs|js)$/);
  }
}

test('build copies JavaScript bytes and preserves runtime names and relative directories', async t => {
  const builder = requireBuilder();
  const sources = {
    ...basicSources,
    'adapters/plain.js': '// Preserve this comment and spacing.\r\nexport const label = "fixture";\r\n',
    'support/nested/value.mjs': 'export const value = 7;\n',
    'support/legacy.cjs': 'module.exports = { value: 9 };\n',
  };
  const installation = await fixture(t, builder, sources);
  succeeded(build(installation));
  await assertJavaScriptTree(join(installation.root, 'dist'), Object.keys(sources));
  for (const [name, contents] of Object.entries(sources)) {
    assert.deepEqual(await readFile(join(installation.root, 'dist', name)), Buffer.from(contents), name);
  }
});

test('typed metadata builds to JavaScript and loads through the real registry under node_modules', async t => {
  const builder = requireBuilder();
  const installation = await fixture(t, builder, {
    'registry.mjs': await readFile(join(packageRoot, 'src/registry.mjs')),
    'runtime.mjs': await readFile(join(packageRoot, 'src/runtime.mjs')),
    'typescript-resolution.mjs': await readFile(join(packageRoot, 'src/typescript-resolution.mjs')),
    'load-failure.mjs': await readFile(join(packageRoot, 'src/load-failure.mjs')),
    'project-environment.mjs': await readFile(join(packageRoot, 'src/project-environment.mjs')),
    'support/label.ts': 'export const label: string = "typed fixture";\n',
    'support/suffix.mts': 'export const suffix: string = "compiled";\n',
    'support/legacy.cts': 'const value: { count: number } = { count: 7 };\nmodule.exports = value;\n',
  });
  const counter = await put(installation.sandbox, 'module-executions.txt', '0');
  await put(installation.root, 'src/adapters/metadata.ts', `
import { readFileSync, writeFileSync } from 'node:fs';
import { label } from '../support/label.js';
import { suffix } from '../support/suffix.mjs';
interface FixtureMetadata { id: string; roots: string[] }
const metadata: FixtureMetadata = { id: label + '-' + suffix, roots: ['@fixture/native'] };
writeFileSync(${JSON.stringify(counter)}, String(Number(readFileSync(${JSON.stringify(counter)}, 'utf8')) + 1));
export const ADAPTER_ID: string = metadata.id;
export const IMPORT_ROOTS: string[] = metadata.roots;
export function find(_module: Record<string, unknown>): unknown[] { return []; }
export async function* run(_agent: unknown, input: unknown) { yield { kind: 'final', output: input }; }
`);
  succeeded(build(installation));
  assert.equal(await readFile(counter, 'utf8'), '0', 'Compilation must not instantiate the metadata module');
  await assertJavaScriptTree(join(installation.root, 'dist'), [
    'registry.mjs', 'runtime.mjs', 'project-environment.mjs', 'load-failure.mjs', 'typescript-resolution.mjs', 'adapters/metadata.js',
    'support/label.js', 'support/suffix.mjs', 'support/legacy.cjs',
  ]);
  const emitted = await readFile(join(installation.root, 'dist/adapters/metadata.js'), 'utf8');
  assert.doesNotMatch(emitted, /interface\s+FixtureMetadata|:\s*FixtureMetadata|:\s*unknown\b|:\s*string\b/);
  for (const name of ['registry.mjs', 'runtime.mjs', 'project-environment.mjs', 'load-failure.mjs', 'typescript-resolution.mjs']) {
    assert.deepEqual(await readFile(join(installation.root, 'dist', name)), await readFile(join(packageRoot, 'src', name)));
  }

  const consumer = join(installation.sandbox, 'consumer');
  const installed = join(consumer, 'node_modules/@omega/bridge-runtime-node');
  await put(installed, 'package.json', JSON.stringify(fixtureManifest));
  // Only emitted JavaScript is installed: neither src nor a TypeScript loader is present.
  for (const name of Object.keys(await snapshot(join(installation.root, 'dist')))) {
    await put(installed, `dist/${name}`, await readFile(join(installation.root, 'dist', name)));
  }
  const driver = await put(consumer, 'inspect.mjs', `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadAdapters } from '@omega/bridge-runtime-node';
import * as metadata from './node_modules/@omega/bridge-runtime-node/dist/adapters/metadata.js';
const adapters = await loadAdapters();
assert.equal(adapters.length, 1);
assert.equal(adapters[0], metadata);
assert.deepEqual(metadata.find({}), []);
const step = await metadata.run(null, { fixture: true }).next();
assert.deepEqual(step, { done: false, value: { kind: 'final', output: { fixture: true } } });
const legacy = createRequire(import.meta.url)('./node_modules/@omega/bridge-runtime-node/dist/support/legacy.cjs');
process.stdout.write(JSON.stringify({ id: metadata.ADAPTER_ID, roots: metadata.IMPORT_ROOTS, legacy: legacy.count }));
`);
  const result = succeeded(node(['--no-experimental-strip-types', driver], consumer));
  assert.deepEqual(JSON.parse(result.stdout), {
    id: 'typed fixture-compiled', roots: ['@fixture/native'], legacy: 7,
  });
  assert.equal(await readFile(counter, 'utf8'), '1', 'Only the explicit consumer import may execute metadata');
});

test('build never evaluates sources or resolves their optional SDK imports', async t => {
  const builder = requireBuilder();
  const installation = await fixture(t, builder);
  const counter = await put(installation.sandbox, 'module-executions.txt', '');
  for (const extension of ['mjs', 'js', 'cjs', 'ts', 'mts', 'cts']) {
    const cjs = ['cjs', 'cts'].includes(extension);
    const typed = ['ts', 'mts', 'cts'].includes(extension);
    await put(installation.root, `src/probes/side-effect-${extension}.${extension}`, [
      cjs ? "const { appendFileSync } = require('node:fs');" : "import { appendFileSync } from 'node:fs';",
      `const marker${typed ? ': string' : ''} = ${JSON.stringify(extension + '\n')};`,
      `appendFileSync(${JSON.stringify(counter)}, marker);`,
      'throw new Error("Source modules must not execute while building");',
      '',
    ].join('\n'));
  }
  await put(installation.root, 'src/adapters/unavailable.ts',
    "import { absent } from '@fixture/sdk-that-is-not-installed';\nexport const metadata: string = absent;\n");
  succeeded(build(installation));
  assert.equal(await readFile(counter, 'utf8'), '', 'No source extension may execute during a build');
  await assertJavaScriptTree(join(installation.root, 'dist'), [
    ...Object.keys(basicSources), 'adapters/unavailable.js',
    'probes/side-effect-mjs.mjs', 'probes/side-effect-js.js', 'probes/side-effect-cjs.cjs',
    'probes/side-effect-ts.js', 'probes/side-effect-mts.mjs', 'probes/side-effect-cts.cjs',
  ]);
});

test('build anchors to its own package rather than the current directory', async t => {
  const builder = requireBuilder();
  const installation = await fixture(t, builder);
  await put(installation.cwd, 'package.json', '{"name":"unrelated-fixture","type":"module"}\n');
  await put(installation.cwd, 'src/registry.mjs', 'throw new Error("wrong source root");\n');
  await put(installation.cwd, 'dist/keep.txt', 'foreign output must survive\n');
  const foreignBefore = await snapshot(installation.cwd);
  const sourceBefore = await snapshot(join(installation.root, 'src'));
  succeeded(build(installation));
  assert.deepEqual(await snapshot(installation.cwd), foreignBefore);
  assert.deepEqual(await snapshot(join(installation.root, 'src')), sourceBefore);
  assert.equal(await readFile(join(installation.root, 'dist/registry.mjs'), 'utf8'), basicSources['registry.mjs']);
});

test('rebuild removes stale owned output without modifying source or sibling files', async t => {
  const builder = requireBuilder();
  const installation = await fixture(t, builder, { ...basicSources, 'old/nested.ts': 'export const old: boolean = true;\n' });
  const sibling = await put(installation.sandbox, 'keep.txt', 'not owned output\n');
  const initialSource = await snapshot(join(installation.root, 'src'));
  succeeded(build(installation));
  assert.deepEqual(await snapshot(join(installation.root, 'src')), initialSource);
  assert.ok(existsSync(join(installation.root, 'dist/old/nested.js')));
  // A source removal is made by the test, never by the builder.
  await rm(join(installation.root, 'src/old'), { recursive: true });
  await put(installation.root, 'dist/stale/declaration.d.ts', 'export declare const stale: string;\n');
  const sourceBefore = await snapshot(join(installation.root, 'src'));
  const packageBefore = await readFile(join(installation.root, 'package.json'));
  const builderBefore = await readFile(installation.script);
  succeeded(build(installation));
  await assertJavaScriptTree(join(installation.root, 'dist'), Object.keys(basicSources));
  assert.deepEqual(await snapshot(join(installation.root, 'src')), sourceBefore);
  assert.deepEqual(await readFile(join(installation.root, 'package.json')), packageBefore);
  assert.deepEqual(await readFile(installation.script), builderBefore);
  assert.equal(await readFile(sibling, 'utf8'), 'not owned output\n');
});

test('build excludes declarations, test modules, fixtures, and documentation', async t => {
  const builder = requireBuilder();
  const excluded = [
    'types.d.ts', 'types.d.mts', 'types.d.cts',
    'adapters/metadata.test.ts', 'adapters/metadata.spec.mts', 'adapters/metadata.test.mjs',
    'test/example.js', 'tests/example.ts', '__tests__/example.mjs',
    'fixtures/example.ts', '__fixtures__/example.mjs', 'adapters/fixtures/example.mts',
    'docs/example.ts', 'docs/README.md', 'README.md',
  ];
  const sources = { ...basicSources, 'adapters/metadata.ts': 'export const id: string = "fixture";\n' };
  for (const name of excluded) {
    sources[name] = /\.d\.(?:ts|mts|cts)$/.test(name)
      ? 'export declare const excluded: string;\n'
      : 'throw new Error("Excluded fixture must not ship");\n';
  }
  const installation = await fixture(t, builder, sources);
  const sourceBefore = await snapshot(join(installation.root, 'src'));
  succeeded(build(installation));
  await assertJavaScriptTree(join(installation.root, 'dist'), ['registry.mjs', 'runtime.mjs', 'adapters/metadata.js']);
  assert.deepEqual(await snapshot(join(installation.root, 'src')), sourceBefore);
});

for (const kind of ['root', 'file', 'directory']) {
  test(`build does not follow a ${kind} source symlink outside its package`, async t => {
    const builder = requireBuilder();
    const installation = await fixture(t, builder);
    succeeded(build(installation));
    const outside = join(installation.sandbox, 'outside');
    await put(outside, 'external.mjs', 'export const outside = "must not be copied";\n');
    const before = await snapshot(outside);
    let output;
    if (kind === 'root') {
      await rm(join(installation.root, 'src'), { recursive: true });
      await symlink(outside, join(installation.root, 'src'), 'dir');
    } else if (kind === 'file') {
      await symlink(join(outside, 'external.mjs'), join(installation.root, 'src/linked.mjs'), 'file');
      output = join(installation.root, 'dist/linked.mjs');
    } else {
      await symlink(outside, join(installation.root, 'src/linked'), 'dir');
      output = join(installation.root, 'dist/linked');
    }
    const result = build(installation);
    if (kind === 'root') {
      assert.notEqual(result.status, 0, 'A source-root symlink must be refused');
      assert.equal(existsSync(join(installation.root, 'dist/external.mjs')), false, 'A linked source root must not be traversed');
    }
    // Descendant symlinks may be explicitly rejected or omitted, but never copied or traversed.
    if (output) assert.equal(existsSync(output), false, 'A linked source must not produce output');
    assert.deepEqual(await snapshot(outside), before);
  });
}

test('build refuses a dist symlink rather than clearing or writing outside its package', async t => {
  const builder = requireBuilder();
  const installation = await fixture(t, builder);
  succeeded(build(installation));
  const outside = join(installation.sandbox, 'outside');
  await put(outside, 'keep.txt', 'outside destination must remain untouched\n');
  const outsideBefore = await snapshot(outside);
  const sourceBefore = await snapshot(join(installation.root, 'src'));
  await rm(join(installation.root, 'dist'), { recursive: true });
  await symlink(outside, join(installation.root, 'dist'), 'dir');
  const result = build(installation);
  assert.notEqual(result.status, 0, 'A destination-root symlink must be refused');
  assert.deepEqual(await snapshot(outside), outsideBefore);
  assert.deepEqual(await snapshot(join(installation.root, 'src')), sourceBefore);
});

for (const extension of ['ts', 'mts', 'cts']) {
  test(`explicit relative .${extension} imports are rejected or emitted as working JavaScript`, async t => {
    const builder = requireBuilder();
    const installation = await fixture(t, builder, {
      ...basicSources,
      [`support/answer.${extension}`]: extension === 'cts'
        ? 'const answer: number = 42;\nmodule.exports = answer;\n'
        : 'const answer: number = 42;\nexport default answer;\n',
    });
    succeeded(build(installation));
    await rm(join(installation.root, 'src/registry.mjs'));
    await put(installation.root, 'src/registry.mjs',
      `import answer from './support/answer.${extension}';\nexport { answer };\n`);
    const result = build(installation);
    if (result.status !== 0) return; // Rejection is an explicitly supported contract.
    await assertJavaScriptTree(join(installation.root, 'dist'), [
      'registry.mjs', 'runtime.mjs', `support/answer.${{ ts: 'js', mts: 'mjs', cts: 'cjs' }[extension]}`,
    ]);
    // Source is removed so a surviving import cannot silently fall back to the input tree.
    await rm(join(installation.root, 'src'), { recursive: true });
    const driver = await put(installation.root, 'inspect.mjs', `
import assert from 'node:assert/strict';
import { answer } from './dist/registry.mjs';
assert.equal(answer, 42);
`);
    succeeded(node(['--no-experimental-strip-types', driver], installation.cwd));
  });
}

test('runtime manifest publishes only dist with preserved package and test metadata', async () => {
  requireBuilder();
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  const workspace = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@omega/bridge-runtime-node');
  assert.equal(manifest.private, true);
  // The manifest carries the workspace version: 690e66b2 bumped every workspace manifest to 1.0.1 together.
  assert.equal(manifest.version, workspace.version);
  assert.equal(manifest.engines?.node, '>=22.18.0');
  assert.equal(manifest.scripts?.test, 'node --test tests/*.test.mjs');
  assert.match(manifest.scripts?.build ?? '', /^node (?:\.\/)?scripts\/build\.mjs$/);
  assert.deepEqual(manifest.files, ['dist']);
  assert.equal(manifest.exports?.['.'], './dist/registry.mjs');
  assert.equal(manifest.exports?.['./runtime'], './dist/runtime.mjs');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.deepEqual(manifest[field] ?? {}, {}, `${field} must not add runtime dependencies`);
  }
});

test('studio adapter declares the build-only runtime dependency and both Node and Python build copies', async () => {
  requireBuilder();
  const manifest = JSON.parse(await readFile(join(repoRoot, 'packages/studio-adapter-bridge/package.json'), 'utf8'));
  assert.equal(manifest.devDependencies?.['@omega/bridge-runtime-node'], 'workspace:*');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(Object.hasOwn(manifest[field] ?? {}, '@omega/bridge-runtime-node'), false,
      `${field} must not add a production Node runtime edge`);
  }
  assert.equal(manifest.dependencies?.['@omega/core'], 'workspace:*');
  assert.equal(manifest.dependencies?.['@omega/studio-protocol'], 'workspace:*');
  const command = manifest.scripts?.build ?? '';
  assert.ok(command.includes('node ../../scripts/build-package-dist.mjs tsc -p tsconfig.json'), 'Keep the existing TypeScript build stage');
  assert.ok(command.includes('../../sdks/python/omega_bridge'), 'Keep the Python runtime source');
  assert.ok(command.includes('dist/omega_bridge'), 'Keep the Python runtime destination');
  assert.ok(command.includes('../bridge-runtime-node/dist'), 'Copy the built Node runtime, not its source');
  assert.ok(command.includes('dist/node_runtime'), 'Declare the Node runtime destination');
});

test('standalone Node runtime assets are listed in the CLI bundle manifest', async () => {
  requireBuilder();
  const input = createReadStream(join(repoRoot, 'packages/cli/scripts/bundle.mjs'), { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let inManifest = false;
  let inFiles = false;
  let files = '';
  try {
    // Inspect only the thin manifest's files declaration, without loading the bundle script.
    for await (const line of lines) {
      if (/\bconst\s+thinPkg\s*=\s*\{/.test(line)) inManifest = true;
      if (!inManifest) continue;
      if (/^\s*files\s*:\s*\[/.test(line)) inFiles = true;
      if (!inFiles) continue;
      files += line + '\n';
      if (/^\s*\],?\s*$/.test(line)) break;
    }
  } finally {
    lines.close();
    input.destroy();
  }
  assert.ok(inFiles, 'The CLI must declare its thin package file list');
  assert.match(files, /['"]node_runtime['"]/, 'CLI bundle must ship the reviewed node_runtime child assets');
});
