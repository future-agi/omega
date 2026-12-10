// Runs one Omega Agents example's own test file (examples/omega-agents/) in a child `node --test`,
// keyless. Each example has its own docs test file, so each gets the snippet runner's full time limit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

export function main(file: string) {
  const env = { ...process.env };
  for (const name of ["NODE_TEST_CONTEXT", "OMEGA_LIVE_VERTEX", "OMEGA_LIVE_MODEL"]) delete env[name];
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { env, encoding: "utf8", timeout: 110_000 });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  assert.match(child.stdout, /^# fail 0$/m);
  assert.doesNotMatch(child.stdout, /^# pass 0$/m);
  return child.stdout;
}
