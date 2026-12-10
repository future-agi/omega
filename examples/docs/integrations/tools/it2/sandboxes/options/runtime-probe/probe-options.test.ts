// isContainerRuntimeAvailable's options, against stand-in container CLIs: binaryPath picks the CLI the
// probe runs, image is the image its smoke container runs, and timeoutMs bounds the whole probe.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isContainerRuntimeAvailable } from "@omega/core";
import { main } from "./probe-options.ts";

test("each option changes the probe's verdict, and the verdict is data, not an exception", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { probes, lines } = await main();

  assert.deepEqual(lines, [
    "working runtime: ok",
    "  args: run --rm --network none --memory 128m --memory-swap 128m --pids-limit 64 alpine:latest true",
    "missing CLI: daemon_unavailable",
    "missing image: image_unavailable (Unable to find image 'omega/missing:1' locally)",
    "slow, timeoutMs 300: daemon_unavailable (runtime smoke run timed out (daemon unresponsive))",
    "slow, timeoutMs 5000: ok"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);

  const [working, missingCli, missingImage, tooShort, longEnough] = probes;
  assert.equal(working!.available, true);
  assert.match(working!.binaryPath, /\/docker$/, "binaryPath is echoed back as given");
  assert.equal(missingCli!.available, false);
  assert.match(missingCli!.detail ?? "", /ENOENT/, "a CLI that cannot start is reported, not thrown");
  assert.equal(missingImage!.image, "omega/missing:1");
  assert.equal(missingImage!.reason, "image_unavailable");
  assert.equal(tooShort!.available, false);
  assert.equal(longEnough!.available, true, "the same runtime passes when the timeout allows its two seconds");
});

test("timeoutMs ends the probe at the timeout, not when the runtime returns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-probe-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hung = join(dir, "hung-docker");
  await writeFile(hung, "#!/bin/sh\nexec sleep 30\n");
  await chmod(hung, 0o755);

  const started = Date.now();
  const probe = await isContainerRuntimeAvailable({ binaryPath: hung, image: "alpine:latest", timeoutMs: 300 });
  const elapsed = Date.now() - started;
  assert.equal(probe.reason, "daemon_unavailable");
  assert.match(probe.detail ?? "", /timed out/);
  assert.ok(elapsed < 5_000, `the probe returned after ${elapsed} ms, long before the 30 s runtime`);
});
