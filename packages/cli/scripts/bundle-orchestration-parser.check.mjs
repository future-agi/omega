// Run after `pnpm --filter @omega/cli build`: `node --test packages/cli/scripts/bundle-orchestration-parser.check.mjs`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.dirname(here);

test('BUNDLE builds and loads the orchestration parser from an isolated copy of the CLI artifact', { timeout: 120_000 }, () => {
  const build = spawnSync(process.execPath, [path.join(here, 'bundle.mjs')], {
    cwd: cli, encoding: 'utf8', timeout: 100_000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(build.status, 0, `CLI bundle failed:\n${build.error ?? ''}\n${build.stderr?.slice(-6500)}`);

  const dir = mkdtempSync(path.join(tmpdir(), 'omega-bundled-parser-'));
  try {
    const artifact = path.join(dir, 'artifact');
    cpSync(path.join(cli, 'dist-bundle'), artifact, { recursive: true, verbatimSymlinks: true });
    const probeOptions = { cwd: dir, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 15_000 };
    const help = spawnSync(process.execPath, [path.join(artifact, 'omega-launch.cjs'), '--help'], probeOptions);
    assert.equal(help.status, 0, `bundled CLI failed to start:\n${help.error ?? ''}\n${help.stderr}`);
    assert.match(help.stdout, /omega .+ terminal-first agent framework/u);

    const chunk = readdirSync(artifact, { recursive: true })
      .filter((file) => file.endsWith('.mjs'))
      .map((file) => path.join(artifact, file))
      .find((file) => /^function checkOrchestrationScriptShape\(/m.test(readFileSync(file, 'utf8')));
    assert.ok(chunk, 'the CLI artifact must include the orchestration scan gate');
    // Export the two internal functions from the copied artifact only. The shipped artifact needs no test entry point.
    appendFileSync(chunk, '\nexport { checkOrchestrationScriptShape as fixtureCheck, loadOrchestrationScriptParser as fixtureLoad };\n');
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { fixtureLoad, fixtureCheck } from ${JSON.stringify(pathToFileURL(chunk).href)};
      await fixtureLoad();
      assert.deepEqual(fixtureCheck('return 1;'), []);
      assert.equal(fixtureCheck('return (1;')[0]?.reason, 'syntax');
    `], probeOptions);
    assert.equal(probe.status, 0, `bundled scan gate failed:\n${probe.error ?? ''}\n${probe.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
