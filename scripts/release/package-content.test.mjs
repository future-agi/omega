import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { preparePackageBins } from '../lib/package-bins.mjs';
import { packageReadme } from './package-readme.mjs';
import { loadDistribution } from './coordinates.mjs';
import { shippedFileKind } from './load-sites.mjs';
import { lintText } from './held-text-lint.mjs';

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'omega-content-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('every declared source bin is checked out with LF line endings, so a core.autocrlf=true (Windows) checkout keeps the shebang preparePackageBins requires', () => {
  const repo = path.resolve(import.meta.dirname, '..', '..');
  const bins = readdirSync(path.join(repo, 'packages'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const manifestPath = path.join(repo, 'packages', entry.name, 'package.json');
    let manifest; try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { return []; }
    const declared = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {});
    return declared.map((relative) => path.posix.join('packages', entry.name, relative)).filter((file) => !file.includes('/dist/'));
  });
  assert.ok(bins.length > 0, 'the workspace declares source bins');
  const attributes = execFileSync('git', ['check-attr', 'eol', '--', ...bins], { cwd: repo, encoding: 'utf8' });
  for (const file of bins) assert.ok(attributes.includes(`${file}: eol: lf\n`), `${file}: .gitattributes must set eol=lf`);
});

test('declared bins fail on missing shebang; valid bins become executable before dist publication', async () => {
  await fixture(async (root) => {
    const staging = path.join(root, 'staging'); await mkdir(staging);
    const file = path.join(staging, 'cli.js');
    const manifest = { name: 'fixture', bin: { fixture: './dist/cli.js' } };
    await writeFile(file, 'console.log("not a Unix executable");\n', { mode: 0o644 });
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest, distDir: staging }), /first line/);
    await writeFile(file, '#!/usr/bin/env node\nconsole.log("help");\n');
    await preparePackageBins({ packageRoot: root, manifest, distDir: staging });
    assert.equal((await stat(file)).mode & 0o777, 0o755);
    assert.ok((await readFile(file, 'utf8')).startsWith('#!/usr/bin/env node\n'));
    await assert.rejects(preparePackageBins({ packageRoot: root, manifest: { bin: '../outside.js' } }), /escapes package/);
  });
});

test('release README keeps limitations, rewrites coordinates and replaces only obsolete availability boilerplate', async () => {
  await fixture(async (root) => {
    const source = '# @omega/core\n\nIt is open source (Apache-2.0) but not published to npm yet. Build the repository (`pnpm install && pnpm build`) and import the built package. Caller supplies clients.\n\n## Limits\n\nExperimental; no interop proof.\n\n```js\nimport { createOmega } from "@omega/core";\n```\n';
    await writeFile(path.join(root, 'README.md'), source);
    const text = await packageReadme(loadDistribution(), { workspaceDir: root, installText: '# release\n\nnpm install @future-agi/omega-core\n' });
    for (const literal of ['Caller supplies clients.', '## Limits', 'Experimental; no interop proof.', 'import { createOmega } from "@future-agi/omega-core";']) assert.ok(text.includes(literal));
    assert.doesNotMatch(text, /@omega\/|not published/);
    assert.equal(await readFile(path.join(root, 'README.md'), 'utf8'), source);
  });
});

test('staging the SDK keeps its server limitation without inverting its pre-release name warning', async () => {
  const workspaceDir = new URL('../../packages/sdk/', import.meta.url);
  const { fileURLToPath } = await import('node:url');
  const text = await packageReadme(loadDistribution(), { workspaceDir: fileURLToPath(workspaceDir), installText: '# SDK\n\nnpm install @future-agi/omega-sdk\n' });
  assert.match(text, /`toManagedAgentSpec`: .*needs a hosted Omega server/);
  // The install-section pointer names where the requirement is; it is below, under "What is in it".
  assert.ok(text.includes('The hosted-server requirement for managed-agent specs, under "What is in it", still applies.'));
  assert.doesNotMatch(text, /requirement above still applies/);
  assert.doesNotMatch(text, /The SDK is not on npm|private.*true|do not `npm install @future-agi/);
  assert.deepEqual(lintText('README.md', text), []);
});

test('preserved Agents README commands and protocol paths are not Python install instructions', () => {
  const options = { commands: ['omega-agents'] };
  assert.deepEqual(lintText('README.md', 'omega-agents --model echo\n[Guide](components/omega-agents.md)\n`omega-agents-session/v1`\n', options), []);
  assert.deepEqual(lintText('package.json', JSON.stringify({ name: '@future-agi/omega-agent-harness', bin: { 'omega-agents': './dist/omega-agents-cli.js' } }), options), []);
  for (const text of ['pip install omega-agents', 'uv add omega-agents', 'from omega_agents.client import OmegaClient', 'import omega_agents', 'Install `omega-agents` from PyPI']) {
    assert.ok(lintText('README.md', text, options).length > 0, text);
  }
  assert.ok(lintText('package.json', JSON.stringify({ dependencies: { 'omega-agents': '1.0.0' } }), options).length > 0);
  assert.ok(lintText('README.md', 'omega-agents --model echo\n').length > 0, 'only a package declaring this bin may document it as a command');
});

test('third-party notice is classified as documentation, never executable code', () => {
  assert.equal(shippedFileKind('THIRD-PARTY-NOTICES'), 'data');
  assert.equal(shippedFileKind('unreviewed-native.node'), undefined);
});
