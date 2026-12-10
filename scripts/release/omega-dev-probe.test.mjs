// scripts/release/lib/omega-dev-probe.mjs checks the plain local `omega dev` start (install-test.mjs and
// hostile-tree-proof.mjs). At RC1 it gave the child the whole parent environment, so an operator shell with FI_APP_URL
// (or FI_API_KEY and FI_SECRET_KEY) started `omega dev` in Future AGI embed mode, and the probe's `#t=<token>` link
// check could reject a healthy install. The child environment now drops those three variables.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as probe from './lib/omega-dev-probe.mjs';

const EMBED = ['FI_APP_URL', 'FI_API_KEY', 'FI_SECRET_KEY'];

test('the probe child does not inherit the Future AGI embed-mode variables', () => {
  assert.equal(typeof probe.probeChildEnv, 'function', 'omega-dev-probe exports the child environment it uses');
  const env = probe.probeChildEnv({ PATH: '/usr/bin', HOME: '/home/operator', FI_APP_URL: 'https://app.example', FI_API_KEY: 'k', FI_SECRET_KEY: 's' }, { npm_config_cache: '/tmp/c' });
  assert.equal(env.FI_APP_URL, undefined);
  assert.equal(env.FI_API_KEY, undefined);
  assert.equal(env.FI_SECRET_KEY, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/operator');
  assert.equal(env.npm_config_cache, '/tmp/c');
});

test("a caller's explicit env still wins, and the parent environment object is not changed", () => {
  assert.equal(typeof probe.probeChildEnv, 'function', 'omega-dev-probe exports the child environment it uses');
  const parent = { PATH: '/usr/bin', FI_APP_URL: 'https://app.example' };
  const env = probe.probeChildEnv(parent, { FI_APP_URL: 'https://explicit.example' });
  assert.equal(env.FI_APP_URL, 'https://explicit.example');
  assert.equal(parent.FI_APP_URL, 'https://app.example');
});

// The path install-test.mjs and hostile-tree-proof.mjs take: probeOmegaDev spawns the `omega` argv it is given. A
// stand-in `omega` records the embed-mode variables it received and exits, so the probe stops at its start check.
test('probeOmegaDev starts omega dev without the embed-mode variables set in the parent shell', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'omega-dev-probe-env-'));
  const fake = path.join(dir, 'fake-omega.mjs');
  const dump = path.join(dir, 'child-env.json');
  await writeFile(fake, [
    "import { writeFileSync } from 'node:fs';",
    "const seen = {};",
    `for (const key of ${JSON.stringify([...EMBED, 'OMEGA_PROBE_TEST_KEEP'])}) seen[key] = process.env[key] ?? null;`,
    'writeFileSync(process.env.OMEGA_PROBE_TEST_DUMP, JSON.stringify(seen));',
    'process.exit(3);',
    ''
  ].join('\n'));
  const keys = [...EMBED, 'OMEGA_PROBE_TEST_KEEP'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, { FI_APP_URL: 'http://127.0.0.1:9/', FI_API_KEY: 'k', FI_SECRET_KEY: 's', OMEGA_PROBE_TEST_KEEP: 'kept' });
  try {
    await assert.rejects(probe.probeOmegaDev({ omega: [process.execPath, fake], project: dir, env: { OMEGA_PROBE_TEST_DUMP: dump } }), /exited early/);
    assert.deepEqual(JSON.parse(await readFile(dump, 'utf8')), { FI_APP_URL: null, FI_API_KEY: null, FI_SECRET_KEY: null, OMEGA_PROBE_TEST_KEEP: 'kept' });
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(dir, { recursive: true, force: true });
  }
});
