// supportsNetworkNone adds the network case, which passes only when the outbound request fails.
// The stand-in network never lets wget or curl reach the host, so the test makes no request.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalSandboxProvider, runSandboxConformance } from "@omega/core";
import type { SandboxExecInput, SandboxProvider } from "@omega/core";
import { main, stubNetwork } from "./network-none.ts";

test("the flag adds the network case; it passes when the request fails and fails when it succeeds", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "local, flag not set: 10 cases, none of them network",
    "network-none: pass, outbound network is blocked (network=none)",
    "network-open: FAIL, outbound network was NOT blocked"
  ]);
});

test("no command that reaches the host provider names wget or curl", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-network-stub-"));
  const inner = createLocalSandboxProvider({ baseDir });
  const seen: SandboxExecInput[] = [];
  const recording: SandboxProvider = {
    kind: inner.kind,
    createWorkspace: (spec) => inner.createWorkspace(spec),
    exec: (ws, input, onOutput) => {
      seen.push(input);
      return inner.exec(ws, input, onOutput);
    },
    collectArtifacts: (ws, patterns, fs, options) => inner.collectArtifacts(ws, patterns, fs, options),
    destroyWorkspace: (ws) => inner.destroyWorkspace(ws)
  };
  try {
    const report = await runSandboxConformance(stubNetwork(recording, false), {
      label: "recorded",
      timeoutKillMs: 1_000,
      supportsNetworkNone: true
    });
    assert.equal(report.failed, 0);
    assert.ok(seen.length > 0);
    for (const input of seen) {
      assert.doesNotMatch([input.command, ...(input.args ?? [])].join(" "), /\b(wget|curl)\b/);
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
