import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../../harness-os-contracts.js";
import { createAgentProcessKernel, restoreAgentProcessKernel, retryAgentProcessFrom } from "../../harness-os-process-kernel.js";
import { loadProcessKernel } from "./durable-process-kernel.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function snapshotFile() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-hruntime-lineage-"));
  dirs.push(dir);
  return path.join(dir, "kernel.json");
}
function richKernel() {
  const kernel = createAgentProcessKernel({ now: () => 1_000 });
  kernel.spawn({
    id: "job", parentProcessId: "parent", traceId: "trace", sessionId: "session", agentId: "agent",
    identity: { role: "worker", metadata: { lineage: { revision: 1 } } },
    metadata: { lineage: { revision: 1 } },
    memoryScopeRef: createMemoryScopeRef({ id: "scope", scope: "process", processId: "job", metadata: { lineage: { revision: 1 } } })
  });
  kernel.start("job", { metadata: { lineage: { revision: 1 } } });
  kernel.recordSpend("job", { tokens: 5, sourceId: "source" });
  return kernel;
}
function setField(value: unknown, keys: readonly string[], replacement: unknown) {
  let parent = value as Record<string, unknown>;
  for (const key of keys.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
  parent[keys[keys.length - 1]!] = replacement;
}
const nestedPaths = [
  { name: "record metadata", keys: ["metadata", "lineage", "revision"] },
  { name: "reference metadata", keys: ["ref", "metadata", "lineage", "revision"] },
  { name: "identity metadata", keys: ["identity", "metadata", "lineage", "revision"] },
  { name: "memory scope metadata", keys: ["memoryScopeRef", "metadata", "lineage", "revision"] },
  { name: "event metadata", keys: ["events", "1", "metadata", "lineage", "revision"] },
  { name: "event spend", keys: ["events", "2", "spend", "tokens"] }
];

describe("HRUNTIME detached process snapshot data", () => {
  it.each(nestedPaths)("HR-F2: snapshotKernel detaches $name from the live kernel", ({ keys }) => {
    const kernel = richKernel();
    const before = JSON.stringify(kernel.getProcess("job"));
    const snapshot = kernel.snapshotKernel();
    setField(snapshot.processes[0], keys, 999);
    expect(JSON.stringify(kernel.getProcess("job"))).toBe(before);
  });

  it.each(nestedPaths)("HR-F2: restore detaches $name from its caller-owned input", ({ keys }) => {
    const snapshot = JSON.parse(JSON.stringify(richKernel().snapshotKernel()));
    const restored = restoreAgentProcessKernel(snapshot, { now: () => 1_000 });
    const before = JSON.stringify(restored.getProcess("job"));
    setField(snapshot.processes[0], keys, 999);
    expect(JSON.stringify(restored.getProcess("job"))).toBe(before);
  });
});

describe("HRUNTIME process snapshot corruption", () => {
  it.each([
    { name: "unknown lifecycle status", keys: ["status"], value: "not-a-status" },
    { name: "empty identity role", keys: ["identity", "role"], value: "" },
    { name: "event belongs to another process", keys: ["events", "1", "processId"], value: "not-job" }
  ])("HR-F3: refuses valid JSON with $name instead of booting it", ({ keys, value }) => {
    const file = snapshotFile();
    const snapshot = richKernel().snapshotKernel();
    setField(snapshot.processes[0], keys, value);
    writeFileSync(file, JSON.stringify(snapshot));
    expect(() => loadProcessKernel({ snapshotPath: file })).toThrow();
  });

  it("malformed JSON does not silently reboot as an empty kernel", () => {
    const file = snapshotFile();
    writeFileSync(file, '{"protocol":');
    expect(() => loadProcessKernel({ snapshotPath: file })).toThrow();
  });

  it("ignores an unpublished partial temp sibling while restoring the committed snapshot", () => {
    const file = snapshotFile();
    const snapshot = richKernel().snapshotKernel();
    writeFileSync(file, JSON.stringify(snapshot));
    writeFileSync(`${file}.tmp-interrupted`, '{"processes":[');
    expect(loadProcessKernel({ snapshotPath: file, now: () => 1_000 }).snapshotKernel()).toEqual(snapshot);
  });
});

describe("HRUNTIME retry lineage through real write-through storage", () => {
  it("persists retry parent, attempt count, identity and dead history without a manual snapshot save", () => {
    const file = snapshotFile();
    const boot = () => loadProcessKernel({ snapshotPath: file, now: () => 1_000 });
    const kernel = boot();
    kernel.spawn({ id: "parent", identity: { role: "supervisor" } });
    kernel.start("parent");
    kernel.spawn({ id: "job", parentProcessId: "parent", traceId: "trace", sessionId: "session", agentId: "agent", identity: { role: "worker" }, permissions: ["read:fs"] });
    kernel.start("job");
    kernel.fail("job", "fixture crash");
    const dead = JSON.stringify(kernel.getProcess("job"));
    const retry = retryAgentProcessFrom(boot(), "job");
    const restored = boot();
    expect(restored.getProcess(retry.ref.id)).toEqual(retry);
    expect(restored.getProcess(retry.ref.id)?.ref).toMatchObject({ parentProcessId: "parent", traceId: "trace", sessionId: "session", agentId: "agent" });
    expect(restored.getProcess(retry.ref.id)?.metadata).toMatchObject({ retryCount: 1, retryOf: "job" });
    expect(JSON.stringify(restored.getProcess("job"))).toBe(dead);
    expect(restored.getProcess(retry.ref.id)?.permissions).toEqual(["read:fs"]);
  });
});
