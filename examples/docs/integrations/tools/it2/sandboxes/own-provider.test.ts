// A provider written from scratch, with an explicit environment allow-list, a byte cap, a timeout
// that kills the process group and exact-path artifact collection, passes every core case, and
// defineHarness runs a governed process's commands through it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CORE_CONFORMANCE_CASES, defineHarness, type SandboxProvider } from "@omega/core";
import { main as harnessMain } from "./own-provider-harness.ts";
import { createDirectorySandboxProvider, main } from "./own-provider.ts";

test("the from-scratch provider passes every core conformance case", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.equal(report.kind, "directory");
  assert.equal(report.cases.length, CORE_CONFORMANCE_CASES.length);
  assert.deepEqual(report.cases.filter((c) => !c.ok).map((c) => c.name), []);
  assert.equal(log.mock.calls.at(-1)!.arguments[0], `from scratch (directory): ${CORE_CONFORMANCE_CASES.length} passed, 0 failed`);
});

test("only PATH and the named variables reach a command, and a path outside the root is refused", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-own-provider-test-"));
  try {
    const provider = createDirectorySandboxProvider(baseDir);
    const workspace = await provider.createWorkspace({ files: { "src/a.txt": "a" } });
    const result = await provider.exec(workspace, { command: "sh", args: ["-c", "env | cut -d= -f1 | sort"], env: { MODE: "ci" } });
    assert.deepEqual(result.stdout.trim().split("\n").filter((name) => !["PWD", "SHLVL", "_"].includes(name)), ["MODE", "PATH"]);
    await assert.rejects(provider.exec(workspace, { command: "true", cwd: "../elsewhere" }), { code: "path_escape" });
    await provider.destroyWorkspace(workspace);
    await provider.destroyWorkspace(workspace);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("defineHarness creates the process's workspace with the provider and runs its command there", async (t) => {
  t.mock.method(console, "log", () => {});
  const value = await harnessMain();
  assert.match(value.workspace, /^ws-/, "a workspace the directory provider made, not the default local one");
  assert.equal(value.ranInWorkspace, true, "the command's working directory is that workspace");
  assert.equal(value.exitCode, 0);
  assert.equal(value.outTxt, "built", "the file the command wrote is in the provider's directory");
  assert.deepEqual(value.lines, [
    "workspace made by the provider: true",
    'command ran in it: true, exit code 0, out.txt says "built"'
  ]);
});

test("the harness calls the provider's exec and collectArtifacts with the process's own workspace", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-own-harness-spy-"));
  const baseDir = await mkdtemp(join(tmpdir(), "omega-own-workspaces-spy-"));
  const inner = createDirectorySandboxProvider(baseDir);
  const calls: string[] = [];
  const spied: SandboxProvider = {
    kind: inner.kind,
    createWorkspace: async (spec) => {
      const workspace = await inner.createWorkspace(spec);
      calls.push(`create ${workspace.id}`);
      return workspace;
    },
    exec: (workspace, input, onOutput) => {
      calls.push(`exec ${workspace.id} ${input.command}`);
      return inner.exec(workspace, input, onOutput);
    },
    collectArtifacts: (workspace, patterns, artifacts, options) => {
      calls.push(`collect ${workspace.id} ${patterns.join(",")}`);
      return inner.collectArtifacts(workspace, patterns, artifacts, options);
    },
    destroyWorkspace: (workspace) => inner.destroyWorkspace(workspace)
  };
  const harness = await defineHarness({ name: "spied-backend", rootDir, sandbox: spied }).start();
  try {
    const run = await harness
      .defineAgentProcess({
        name: "builder",
        main: async (ctx) => {
          await ctx.exec({ command: "sh", args: ["-c", "echo built > out.txt"] });
          const refs = await ctx.artifacts.store(["out.txt"]);
          return { id: ctx.workspace.id, stored: refs.length };
        }
      })
      .start();
    const id = run.value!.id;
    assert.equal(run.value!.stored, 1);
    assert.deepEqual(calls, [`create ${id}`, `exec ${id} sh`, `collect ${id} out.txt`]);
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
    await rm(baseDir, { recursive: true, force: true });
  }
});
