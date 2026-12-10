import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentProcessError,
  createAgentProcessKernel,
  restoreAgentProcessKernel,
  summarizeAgentProcess,
  type AgentProcessKernelSnapshot
} from "../../harness-os-process-kernel.js";
import { loadProcessKernel } from "./durable-process-kernel.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function snapshotFile() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-hruntime-permissions-"));
  dirs.push(dir);
  return path.join(dir, "kernel.json");
}

function validSnapshot(): AgentProcessKernelSnapshot {
  const kernel = createAgentProcessKernel({ now: () => 1_000 });
  kernel.spawn({ id: "job", identity: { role: "worker" }, permissions: ["read:fs"] });
  return kernel.snapshotKernel();
}

function withPermissions(value: unknown): AgentProcessKernelSnapshot {
  const snapshot = JSON.parse(JSON.stringify(validSnapshot()));
  if (value === undefined) delete snapshot.processes[0].permissions;
  else snapshot.processes[0].permissions = structuredClone(value);
  return snapshot;
}

function expectInvalidSnapshot(restore: () => unknown) {
  let error: unknown;
  try { restore(); } catch (caught) { error = caught; }
  // Refuse at restore, not later in summarizeAgentProcess, and not as a raw TypeError.
  expect(error).toBeInstanceOf(AgentProcessError);
  expect(error).toMatchObject({ code: "invalid_snapshot" });
}

const malformed = [
  { name: "missing permissions", value: undefined },
  { name: "null permissions", value: null },
  { name: "numeric permissions", value: 7 },
  { name: "boolean permissions", value: false },
  { name: "string permissions", value: "read:fs" },
  { name: "plain-object permissions", value: {} },
  { name: "array-like-object permissions", value: { 0: "read:fs", length: 1 } }
];

for (const mode of ["direct", "file"] as const) {
  describe(`FS-01 ${mode} snapshot permissions`, () => {
    it.each(malformed)("refuses $name with invalid_snapshot", ({ value }) => {
      const snapshot = withPermissions(value);
      const before = JSON.stringify(snapshot);
      if (mode === "direct") {
        expectInvalidSnapshot(() => restoreAgentProcessKernel(snapshot));
        expect(JSON.stringify(snapshot)).toBe(before);
      } else {
        const file = snapshotFile();
        writeFileSync(file, before);
        expectInvalidSnapshot(() => loadProcessKernel({ snapshotPath: file }));
        expect(readFileSync(file, "utf8")).toBe(before);
      }
    });

    it.each([
      { name: "empty permissions", value: [] },
      { name: "populated permissions", value: ["read:fs", "write:fs"] }
    ])("preserves and summarizes $name without caller aliases", ({ value }) => {
      const snapshot = withPermissions(value);
      const file = mode === "file" ? snapshotFile() : undefined;
      if (file) writeFileSync(file, JSON.stringify(snapshot));
      const restored = file
        ? loadProcessKernel({ snapshotPath: file, now: () => 1_000 })
        : restoreAgentProcessKernel(snapshot, { now: () => 1_000 });
      expect(summarizeAgentProcess(restored.getProcess("job")!).permissions).toEqual(value);
      (snapshot.processes[0]!.permissions as string[]).push("caller:mutation");
      expect(summarizeAgentProcess(restored.getProcess("job")!).permissions).toEqual(value);
      expect(restored.snapshotKernel().processes[0]!.permissions).toEqual(value);
    });
  });
}
