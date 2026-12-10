// MachineExecSandboxProviderOptions, each option's effect: machine is checked when the provider is
// built, every docker call goes to dockerBinary, defaultTimeoutMs stops a long command (exit 124),
// maxOutputBytes cuts output, and maxArtifactBytes refuses a larger file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./machine-exec-options.ts";

test("each option changes what the machine provider does", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, slow, loud, kept, refused, calls } = await main();

  assert.ok(calls.length >= 5, "creating, running, collecting and removing all went through the stand-in");
  assert.deepEqual([...new Set(calls)], ["exec -i"], "every call is a docker exec against the container");

  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, 124, "a stopped exec never reports success, even when the CLI exits 0");
  assert.ok(slow.durationMs < 4_000, `sleep 5 was cut at the 300 ms default, not run out (${slow.durationMs} ms)`);

  assert.equal(loud.stdout.length, 512);
  assert.equal(loud.truncated, true);

  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.sizeBytes, 600, "under the 1,024-byte ceiling the file is collected whole");
  assert.equal(refused, "refused (spawn_failed)");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
  assert.deepEqual(lines, [
    "bad providerRef: invalid_options: machine.providerRef must be a container id/name (a claimed machine's record carries one).",
    "terminated machine: invalid_options: Machine m-7 is terminated; a destroyed room cannot host workspaces.",
    "workspace root: /workspaces/omega-sbx-ws_<id>",
    'docker calls: all made to the stand-in, as "exec -i"',
    "sleep 5: timedOut true, exit code 124",
    "5,000 bytes printed: 512 kept, truncated true",
    "600-byte file: 1 artifact of 600 bytes; 5,000-byte file: refused (spawn_failed)"
  ]);
});
