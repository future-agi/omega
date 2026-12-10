// label names the report, outputCapBytes and timeoutKillMs set the bounds the truncation and kill
// cases use, and artifactBaseDir is where the kit keeps (then removes) its artifact store.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { runSandboxConformance, type SandboxProvider } from "@omega/core";
import { freePorts, main as services } from "./services.ts";
import { main } from "./limits.ts";

test("each limit option shows up in its case and in the report", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report } = await main();
  assert.equal(report.provider, "local, tight limits");
  assert.equal(report.failed, 0);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "provider: local, tight limits",
    "output-cap-truncation: firehose output capped at <= 256 bytes and flagged truncated",
    "timeout-kill: killed at ~500ms"
  ]);
});

test("artifactBaseDir holds the kit's artifact store while the run lasts, and timeoutKillMs reaches exec", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createLocalSandboxProvider } = await import("@omega/core");
  const base = await mkdtemp(join(tmpdir(), "omega-conf-test-"));
  const artifacts = await mkdtemp(join(tmpdir(), "omega-conf-test-artifacts-"));
  const inner = createLocalSandboxProvider({ baseDir: base });
  const roots: string[] = [];
  const sleepTimeouts: (number | undefined)[] = [];
  const observed: SandboxProvider = {
    kind: inner.kind,
    createWorkspace: (spec) => inner.createWorkspace(spec),
    exec: (ws, input, onOutput) => {
      if (input.args?.includes("sleep 30")) sleepTimeouts.push(input.timeoutMs);
      return inner.exec(ws, input, onOutput);
    },
    collectArtifacts: (ws, patterns, fs, options) => {
      roots.push(fs.root);
      return inner.collectArtifacts(ws, patterns, fs, options);
    },
    destroyWorkspace: (ws) => inner.destroyWorkspace(ws)
  };
  try {
    const report = await runSandboxConformance(observed, { label: "observed", timeoutKillMs: 500, artifactBaseDir: artifacts });
    assert.equal(report.failed, 0);
    assert.equal(roots.length, 1);
    assert.ok(roots[0]!.startsWith(artifacts), `${roots[0]} is under ${artifacts}`);
    assert.deepEqual(await readdir(artifacts), [], "the kit removes its store when it finishes");
    assert.deepEqual(sleepTimeouts, [500], "timeoutKillMs is the timeout the kill case passes to exec");
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
});

test("services adds the four service cases, each run against the server command you supply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await services(await freePorts(4));
  const names = report.cases.filter((c) => c.name.startsWith("service-")).map((c) => c.name);
  assert.deepEqual(names, [
    "service-start-reachable-body-loopback-logs-stop",
    "service-destroy-kills",
    "service-duplicate-id-fails-closed",
    "service-unreachable-fails-closed"
  ]);
  assert.equal(report.failed, 0);
  assert.equal(log.mock.calls.at(-1)!.arguments[0], `${report.cases.length} passed, 0 failed`);
});
