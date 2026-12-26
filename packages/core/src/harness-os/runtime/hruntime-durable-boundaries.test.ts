import { closeSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProcessKernel, type PreemptibleProcessKernel } from "./durable-process-kernel.js";
import { runWithPersistenceSyncIoForTest, type PersistenceSyncIoForTesting } from "./persistence.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-hruntime-boundary-"));
  dirs.push(dir);
  const snapshotPath = path.join(dir, "kernel.json");
  let at = 1_000;
  const boot = () => loadProcessKernel({ snapshotPath, now: () => at });
  const kernel = boot();
  return { dir, snapshotPath, boot, kernel, tick: () => { at += 1_000; } };
}
function spawn(kernel: PreemptibleProcessKernel) {
  kernel.spawn({ id: "job", identity: { role: "worker" }, parentProcessId: "parent", sessionId: "session", traceId: "trace" });
}
const mutators: { name: string; prepare?: (k: PreemptibleProcessKernel) => void; mutate: (k: PreemptibleProcessKernel) => unknown }[] = [
  { name: "spawn", mutate: spawn },
  { name: "start", prepare: spawn, mutate: (k) => k.start("job") },
  { name: "heartbeat", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.heartbeat("job") },
  { name: "pause", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.pause("job") },
  { name: "resume", prepare: (k) => { spawn(k); k.start("job"); k.pause("job"); }, mutate: (k) => k.resume("job") },
  { name: "hibernate", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.hibernate("job") },
  { name: "wake", prepare: (k) => { spawn(k); k.start("job"); k.hibernate("job"); }, mutate: (k) => k.wake("job") },
  { name: "requestStop", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.requestStop("job") },
  { name: "stop", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.stop("job") },
  { name: "kill", prepare: spawn, mutate: (k) => k.kill("job", { category: "budget" }) },
  { name: "fail", prepare: spawn, mutate: (k) => k.fail("job", "fixture failure") },
  { name: "recordSpend", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.recordSpend("job", { tokens: 7, sourceId: "fixture-spend" }) },
  { name: "markStale", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.markStale(1) },
  { name: "markOrphans", prepare: spawn, mutate: (k) => k.markOrphans({ failOrphans: true }) },
  { name: "preempt", prepare: (k) => { spawn(k); k.start("job"); }, mutate: (k) => k.preempt("job", "fixture pressure") }
];

describe("HRUNTIME every process mutation survives a fresh file-store reader", () => {
  it.each(mutators)("commits $name including identity and event history", ({ prepare, mutate }) => {
    const { kernel, boot, tick } = fixture();
    prepare?.(kernel);
    tick();
    const before = JSON.stringify(kernel.snapshotKernel().processes);
    mutate(kernel);
    expect(JSON.stringify(kernel.snapshotKernel().processes)).not.toBe(before);
    expect(boot().snapshotKernel()).toEqual(kernel.snapshotKernel());
  });
});

function failingIo(boundary: string): Partial<PersistenceSyncIoForTesting> {
  if (boundary === "open") return { openSync: () => { throw new Error("fixture-open"); } };
  if (boundary === "close") return { closeSync: (fd) => { closeSync(fd); throw new Error("fixture-close"); } };
  if (boundary === "rename") return { renameSync: () => { throw new Error("fixture-rename"); } };
  let writes = 0;
  return { writeSync: (fd, data, offset, length) => {
    if (writes++ > 0) throw new Error("fixture-partial-write");
    return writeSync(fd, data, offset, Math.min(9, length));
  } };
}

describe("HRUNTIME file snapshot interruption boundaries", () => {
  it.each(mutators)("HR-F1: rejected $name changes neither live state nor committed state", ({ prepare, mutate }) => {
    const { kernel, boot, tick } = fixture();
    prepare?.(kernel);
    tick();
    const before = kernel.snapshotKernel();
    const transitions: string[] = [];
    const remove = kernel.onTransition!((event) => transitions.push(event.to));
    try {
      expect(() => runWithPersistenceSyncIoForTest(failingIo("rename"), () => mutate(kernel))).toThrow("fixture-rename");
      expect(kernel.snapshotKernel()).toEqual(before);
      expect(boot().snapshotKernel()).toEqual(before);
      expect(transitions).toEqual([]);
    } finally { remove(); }
  });

  it.each(["open", "partial-write", "close", "rename"])("%s failure preserves last published bytes and reboots them", (boundary) => {
    const { kernel, boot, dir, snapshotPath } = fixture();
    spawn(kernel);
    const committed = readFileSync(snapshotPath, "utf8");
    const before = boot().snapshotKernel();
    expect(() => runWithPersistenceSyncIoForTest(failingIo(boundary), () => kernel.start("job"))).toThrow(`fixture-${boundary}`);
    expect(readFileSync(snapshotPath, "utf8")).toBe(committed);
    expect(boot().snapshotKernel()).toEqual(before);
    // Only the rename comes after the copy of the committed record is made.
    expect(readdirSync(dir).sort()).toEqual(boundary === "rename" ? ["kernel.json", "kernel.json.bak"] : ["kernel.json"]);
  });

  it("a publish followed by an exception is indeterminate, and fresh boot observes the published state", () => {
    const { kernel, boot } = fixture();
    spawn(kernel);
    expect(() => runWithPersistenceSyncIoForTest({ renameSync: (from, to) => {
      renameSync(from, to);
      throw new Error("fixture-after-publish");
    } }, () => kernel.start("job"))).toThrow("fixture-after-publish");
    expect(boot().getProcess("job")?.status).toBe("running");
    expect(boot().getEvents("job").map((event) => event.type)).toEqual(["spawned", "started"]);
  });

  it("HR-F1: a rejected pre-publication write must not expose an uncommitted running process", () => {
    const { kernel, boot } = fixture();
    spawn(kernel);
    expect(() => runWithPersistenceSyncIoForTest(failingIo("rename"), () => kernel.start("job"))).toThrow("fixture-rename");
    expect(kernel.getProcess("job")).toEqual(boot().getProcess("job"));
  });

  it("HR-F1: transition subscribers must not observe success before snapshot publication", () => {
    const { kernel } = fixture();
    spawn(kernel);
    const observed: string[] = [];
    const unsubscribe = kernel.onTransition!((event) => observed.push(event.to));
    try {
      expect(() => runWithPersistenceSyncIoForTest(failingIo("rename"), () => kernel.start("job"))).toThrow("fixture-rename");
      expect(observed).toEqual([]);
    } finally { unsubscribe(); }
  });

  it("HR-F1: later successful writes must not commit an earlier rejected spend", () => {
    const { kernel, boot } = fixture();
    spawn(kernel);
    kernel.start("job");
    expect(() => runWithPersistenceSyncIoForTest(failingIo("rename"), () => kernel.recordSpend("job", { tokens: 7 }))).toThrow("fixture-rename");
    kernel.heartbeat("job");
    expect(boot().getProcess("job")?.spend.tokens).toBe(0);
  });
});
