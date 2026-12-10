import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaDelegatedWorkerAdapterManifest } from "@omega/core";
import { benchSchedulePlanCommand, benchSchedulePreflightCommand, benchScheduleRunCommand } from "./bench-schedule-command.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { contextCommand } from "./context-command.js";
import { delegatedWorkAdapterRunCommand, type DelegatedWorkAdapterRunCommandDeps } from "./delegated-work-adapter-command.js";
import { delegatedWorkLeaseTransitionCommand, type DelegatedWorkLeaseTransitionCommandDeps } from "./delegated-work-artifact-command.js";
import { main } from "./index.js";

// A shared helper's usage error must name the subcommand the user actually typed; each case below
// used to print a sibling's usage line (or a subcommand that does not exist, like `lease-expired`).

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-usage-errors-"));
  dirs.push(dir);
  return dir;
}

const silentIo = { stdout: { write: () => true } };

describe("usage errors name the invoked subcommand", () => {
  it("bench schedule-plan keeps its own usage line", async () => {
    await expect(benchSchedulePlanCommand([])).rejects.toThrow(/^Usage: omega bench schedule-plan /);
  });

  it("bench schedule-preflight", async () => {
    await expect(benchSchedulePreflightCommand([])).rejects.toThrow(/^Usage: omega bench schedule-preflight /);
  });

  it("bench schedule-run", async () => {
    const dir = await tempDir();
    await expect(benchScheduleRunCommand(["--schedule-run-store", path.join(dir, "runs.json")]))
      .rejects.toThrow(/^Usage: omega bench schedule-run /);
  });

  it("delegated-work lease-expire (not `lease-expired`)", async () => {
    const deps = {} as DelegatedWorkLeaseTransitionCommandDeps;
    await expect(delegatedWorkLeaseTransitionCommand([], deps, "expired")).rejects.toThrow(/^Usage: omega delegated-work lease-expire </);
    await expect(delegatedWorkLeaseTransitionCommand([], deps, "released")).rejects.toThrow(/^Usage: omega delegated-work lease-release </);
    await expect(delegatedWorkLeaseTransitionCommand([], deps, "conflict")).rejects.toThrow(/^Usage: omega delegated-work lease-conflict </);
  });

  it("delegated-work lease-transition keeps its own usage when the target is missing", async () => {
    const deps = {} as DelegatedWorkLeaseTransitionCommandDeps;
    await expect(delegatedWorkLeaseTransitionCommand(["--status", "expired"], deps))
      .rejects.toThrow(/^Usage: omega delegated-work lease-transition </);
  });

  it("code-worker continue", async () => {
    const dir = await tempDir();
    await expect(codeWorkerCommand(["continue", "--sandbox-root", dir], { ...silentIo, cwd: dir, env: {} }))
      .rejects.toThrow(/^Usage: omega code-worker continue /);
  });

  it("code-worker chat keeps its own usage line", async () => {
    const dir = await tempDir();
    await expect(codeWorkerCommand(["chat", "--sandbox-root", dir], { ...silentIo, cwd: dir, env: {} }))
      .rejects.toThrow(/^Usage: omega code-worker chat /);
  });

  it("code-worker daemon", async () => {
    await expect(codeWorkerCommand(["daemon"], { ...silentIo, env: {} })).rejects.toThrow(/^Usage: omega code-worker daemon /);
  });

  it("code-worker mailbox-run keeps its own usage line", async () => {
    await expect(codeWorkerCommand(["mailbox-run"], { ...silentIo, env: {} })).rejects.toThrow(/^Usage: omega code-worker mailbox-run /);
  });

  it("delegated-work adapter-run without a task (not `omega subagent run`)", async () => {
    const dir = await tempDir();
    const manifestPath = path.join(dir, "adapter.json");
    const manifest = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:usage-test",
      createdAt: "2026-09-23T00:00:00.000Z",
      name: "Usage test",
      runtimeKind: "code_worker",
      command: process.execPath,
      args: [],
      taskDelivery: "stdin",
      roles: ["implementer"],
      capabilityRefs: ["code_edit"]
    });
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
    const deps = { printDelegatedWorkRecord: () => undefined } as DelegatedWorkAdapterRunCommandDeps;
    await expect(delegatedWorkAdapterRunCommand([manifestPath, "--adapter-store", path.join(dir, "adapters.json")], deps))
      .rejects.toThrow(/^Usage: omega delegated-work adapter-run /);
  });

  it("delegated-work code-worker-admit without a task (not `omega subagent run`)", async () => {
    await expect(main(["delegated-work", "code-worker-admit"]))
      .rejects.toThrow(/^Usage: omega delegated-work code-worker-admit /);
  });

  it("context repair-policy-rollback-rehearse", async () => {
    await expect(contextCommand(["repair-policy-rollback-rehearse"], silentIo))
      .rejects.toThrow(/^Usage: omega context repair-policy-rollback-rehearse /);
  });

  it("context repair-policy-rollback keeps its own usage line", async () => {
    await expect(contextCommand(["repair-policy-rollback"], silentIo))
      .rejects.toThrow(/^Usage: omega context repair-policy-rollback /);
  });
});
