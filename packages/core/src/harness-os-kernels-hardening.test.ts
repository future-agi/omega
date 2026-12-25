import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentProcessKernel, restoreAgentProcessKernel, type AgentProcessKernel, type AgentProcessRecord } from "./harness-os-process-kernel.js";
import {
  createAgentProcessKernelSqliteSnapshotStore,
  createDurableProcessKernel,
  loadProcessKernel,
  PROCESS_PREEMPTED_METADATA_KEY,
  preemptProcess,
  type AgentProcessKernelSnapshotStore
} from "./harness-os/runtime/durable-process-kernel.js";
import {
  findOrphanAgentProcesses,
  getAgentProcessTree,
  killAgentProcessTree,
  listAgentProcessDescendants,
  listAgentProcessRoots,
  requestStopAgentProcessTree,
  retryAgentProcessFrom
} from "./harness-os/process/tree.js";

/** Process-tree and durable-kernel invariants: order, scale, restart, crash, corruption. */
let dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(path.join(tmpdir(), "omega-kernels-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

const spawnRunning = (k: AgentProcessKernel, id: string, parent?: string): void => {
  k.spawn({ id, identity: { role: "worker" }, ...(parent !== undefined ? { parentProcessId: parent } : {}) });
  k.start(id);
};
let seed = 7;
const rnd = (): number => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

describe("process tree at scale and under random shapes", () => {
  it("a 2000-deep chain and a 3000-wide fan read, kill children-first and stay idempotent", () => {
    const k = createAgentProcessKernel();
    spawnRunning(k, "n0");
    for (let i = 1; i < 2000; i += 1) spawnRunning(k, `n${i}`, `n${i - 1}`);
    expect(listAgentProcessDescendants(k, "n0")).toHaveLength(1999);
    let depth = 0;
    for (let node = getAgentProcessTree(k, "n0"); node.children.length > 0; node = node.children[0]!) depth += 1;
    expect(depth).toBe(1999);
    const entries = killAgentProcessTree(k, "n0");
    expect(entries[0]!.id).toBe("n1999");
    expect(entries.at(-1)!.id).toBe("n0");
    expect(entries.every((e) => e.outcome === "applied" && e.status === "killed")).toBe(true);
    expect(killAgentProcessTree(k, "n0").every((e) => e.outcome === "skipped")).toBe(true);

    const fan = createAgentProcessKernel();
    spawnRunning(fan, "root");
    for (let i = 0; i < 3000; i += 1) spawnRunning(fan, `c${i}`, "root");
    expect(killAgentProcessTree(fan, "root")).toHaveLength(3001);
    expect(fan.listProcesses().every((r) => r.status === "killed")).toBe(true);
  });

  it("random forests: a kill never leaves a live process under a dead ancestor, touches nothing outside the subtree, and a second kill changes nothing", () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const k = createAgentProcessKernel();
      const n = 2 + Math.floor(rnd() * 25);
      const parentOf = new Map<string, string | undefined>();
      for (let i = 0; i < n; i += 1) {
        const parent = i > 0 && rnd() < 0.85 ? `p${Math.floor(rnd() * i)}` : undefined;
        parentOf.set(`p${i}`, parent);
        spawnRunning(k, `p${i}`, parent);
      }
      const target = `p${Math.floor(rnd() * n)}`;
      const inSubtree = (id: string): boolean => { for (let cur: string | undefined = id; cur !== undefined; cur = parentOf.get(cur)) if (cur === target) return true; return false; };
      const order: string[] = [];
      const spy = new Proxy(k, { get(t, prop, r) { const v = Reflect.get(t, prop, r) as unknown; if (prop === "kill") return (id: string, o?: never) => { for (const rec of t.listProcesses()) if (rec.ref.parentProcessId === id) expect(rec.status, `${id} killed before child ${rec.ref.id}`).toBe("killed"); order.push(id); return t.kill(id, o); }; return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v; } });
      const entries = killAgentProcessTree(spy, target);
      expect(new Set(order)).toEqual(new Set([...parentOf.keys()].filter(inSubtree)));
      expect(entries).toHaveLength(order.length);
      for (const rec of k.listProcesses()) expect(rec.status === "killed", rec.ref.id).toBe(inSubtree(rec.ref.id));
      const events = k.listProcesses().map((r) => k.getEvents(r.ref.id).length);
      killAgentProcessTree(k, target);
      expect(k.listProcesses().map((r) => k.getEvents(r.ref.id).length)).toEqual(events);
      // survivors under a killed ancestor outside the subtree do not exist; orphans are exactly live children of the dead
      const orphans = findOrphanAgentProcesses(k.listProcesses()).map((r) => r.ref.id);
      expect(orphans).toEqual([]);
    }
  });

  it("a kill that fails midway reports the failure and leaves the already-killed leaves killed (no half-state is hidden)", () => {
    const k = createAgentProcessKernel();
    spawnRunning(k, "r"); spawnRunning(k, "a", "r"); spawnRunning(k, "b", "r");
    const flaky = new Proxy(k, { get(t, prop, r) { const v = Reflect.get(t, prop, r) as unknown; if (prop === "kill") return (id: string, o?: never) => { if (id === "b") throw new Error("kernel refused"); return t.kill(id, o); }; return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v; } });
    expect(() => killAgentProcessTree(flaky, "r")).toThrow("kernel refused");
    expect(k.getProcess("a")!.status).toBe("killed");
    expect(k.getProcess("r")!.status).toBe("running");
    const rest = killAgentProcessTree(k, "r");
    expect(rest.filter((e) => e.outcome === "skipped").map((e) => e.id)).toEqual(["a"]);
    expect(k.getProcess("r")!.status).toBe("killed");
  });

  it("requestStop skips starting and hibernating members and drains running/paused leaves first", () => {
    const k = createAgentProcessKernel();
    spawnRunning(k, "r"); spawnRunning(k, "paused", "r"); k.pause("paused");
    k.spawn({ id: "starting", identity: { role: "w" }, parentProcessId: "r" });
    spawnRunning(k, "sleeper", "r"); k.hibernate("sleeper");
    const entries = requestStopAgentProcessTree(k, "r");
    const by = Object.fromEntries(entries.map((e) => [e.id, e.outcome]));
    expect(by).toMatchObject({ paused: "applied", r: "applied", starting: "skipped", sleeper: "skipped" });
    expect(entries.at(-1)!.id).toBe("r");
  });

  it("killing a leaf makes nothing an orphan, killing a parent with the cascade leaves no orphans, a bare parent kill orphans its live children", () => {
    const k = createAgentProcessKernel();
    spawnRunning(k, "r"); spawnRunning(k, "c", "r"); spawnRunning(k, "g", "c");
    k.kill("g");
    expect(k.listOrphans()).toEqual([]);
    k.kill("r");
    expect(k.listOrphans().map((o) => o.ref.id)).toEqual(["c"]);
    expect(listAgentProcessRoots(k).map((o) => o.ref.id).sort()).toEqual(["c", "r"]);
  });

  it("retry: maxRetries 0 refuses the first retry; negative, fractional and NaN ceilings are invalid_argument; budget, permissions and parent carry over", () => {
    const k = createAgentProcessKernel();
    spawnRunning(k, "p");
    k.spawn({ id: "w", identity: { role: "w" }, parentProcessId: "p", permissions: ["tool.read"] as never, budget: { maxCostUsd: 2 } as never });
    k.start("w"); k.fail("w", "boom");
    expect(() => retryAgentProcessFrom(k, "w", { maxRetries: 0 })).toThrowError(/Retry limit exceeded/);
    for (const bad of [-1, 1.5, Number.NaN]) expect(() => retryAgentProcessFrom(k, "w", { maxRetries: bad })).toThrowError(/maxRetries must be a non-negative integer/);
    const again = retryAgentProcessFrom(k, "w");
    expect(again.ref.parentProcessId).toBe("p");
    expect(again.permissions).toEqual(["tool.read"]);
    expect(again.budget).toMatchObject({ maxCostUsd: 2 });
    expect(again.metadata).toMatchObject({ retryOf: "w", retryCount: 1 });
    expect(k.getProcess("w")!.status).toBe("failed");
  });
});

describe("durable process kernel: restart and crash", () => {
  it("every mutating verb reaches disk: a kernel reloaded after each step equals the live one", () => {
    const file = path.join(tmp(), "kernel.json");
    const live = loadProcessKernel({ snapshotPath: file });
    const same = (label: string): void => {
      const reloaded = loadProcessKernel({ snapshotPath: file });
      expect(reloaded.listProcesses(), label).toEqual(live.listProcesses());
      for (const r of live.listProcesses()) expect(reloaded.getEvents(r.ref.id), `${label} events ${r.ref.id}`).toEqual(live.getEvents(r.ref.id));
    };
    live.spawn({ id: "a", identity: { role: "w" } }); same("spawn");
    live.start("a"); same("start");
    live.heartbeat("a"); same("heartbeat");
    live.pause("a"); same("pause");
    live.resume("a"); same("resume");
    live.hibernate("a"); same("hibernate");
    live.wake("a"); same("wake");
    live.recordSpend("a", { usd: 0.5 } as never); same("recordSpend");
    live.requestStop("a"); same("requestStop");
    live.stop("a"); same("stop");
    live.spawn({ id: "b", identity: { role: "w" } }); live.start("b"); live.kill("b"); same("kill");
    live.spawn({ id: "c", identity: { role: "w" } }); live.start("c"); live.fail("c", "why"); same("fail");
    live.spawn({ id: "o", identity: { role: "w" }, parentProcessId: "b" }); live.start("o"); same("spawn orphan");
    live.markOrphans(); same("markOrphans");
    live.spawn({ id: "s", identity: { role: "w" } }); live.start("s"); live.markStale(0); same("markStale");
    live.spawn({ id: "q", identity: { role: "w" } }); live.start("q"); preemptProcess(live, "q", "needed"); same("preemptProcess (no wrapper write)");
  });

  it("preempt through the wrapper is paused+resumable, marked, durable across restart, and only legal from running", () => {
    const file = path.join(tmp(), "kernel.json");
    const k = loadProcessKernel({ snapshotPath: file });
    k.spawn({ id: "a", identity: { role: "w" } }); k.start("a");
    const rec = k.preempt("a", "slot reclaimed");
    expect(rec.status).toBe("paused");
    const reloaded = loadProcessKernel({ snapshotPath: file });
    expect(reloaded.getProcess("a")!.status).toBe("paused");
    expect(JSON.stringify(reloaded.getEvents("a"))).toContain(PROCESS_PREEMPTED_METADATA_KEY);
    expect(reloaded.resume("a").status).toBe("running");
    expect(() => reloaded.preempt("missing", "x")).toThrow();
    reloaded.stop("a");
    expect(() => reloaded.preempt("a", "late")).toThrow();
  });

  it("an illegal transition throws, changes nothing and writes no snapshot", () => {
    let saves = 0;
    const store: AgentProcessKernelSnapshotStore = { loadSnapshot: () => undefined, saveSnapshot: () => { saves += 1; } };
    const k = createDurableProcessKernel(createAgentProcessKernel(), store);
    k.spawn({ id: "a", identity: { role: "w" } });
    const before = saves;
    expect(() => k.pause("a")).toThrow(); // not running yet
    expect(() => k.kill("nope")).toThrow();
    expect(saves).toBe(before);
    expect(k.getProcess("a")!.status).toBe("starting");
  });

  it("the file store replaces the snapshot atomically: only the copy next to it, no temp files left, and the file is whole JSON after 200 writes", () => {
    const dir = tmp();
    const file = path.join(dir, "kernel.json");
    const k = loadProcessKernel({ snapshotPath: file });
    for (let i = 0; i < 200; i += 1) k.spawn({ id: `p${i}`, identity: { role: "w" } });
    expect(readdirSync(dir).sort()).toEqual(["kernel.json", "kernel.json.bak"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toBeTruthy();
    expect(loadProcessKernel({ snapshotPath: file }).listProcesses()).toHaveLength(200);
  });

  it("a corrupt or foreign snapshot fails closed instead of booting an empty kernel", () => {
    const file = path.join(tmp(), "kernel.json");
    writeFileSync(file, "{not json");
    expect(() => loadProcessKernel({ snapshotPath: file })).toThrow(SyntaxError);
    writeFileSync(file, JSON.stringify({ hello: 1 }));
    expect(() => loadProcessKernel({ snapshotPath: file })).toThrow(/Unexpected kernel snapshot protocol/);
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ hello: 1 })); // not overwritten
  });

  it("a store whose save throws surfaces the error to the caller (never a silent loss)", () => {
    const k = loadProcessKernel({ snapshotStore: { loadSnapshot: () => undefined, saveSnapshot: () => { throw new Error("disk full"); } } });
    expect(() => k.spawn({ id: "a", identity: { role: "w" } })).toThrow("disk full");
  });

  it("with no store the kernel is plain memory but still has preempt", () => {
    const k = loadProcessKernel({});
    k.spawn({ id: "a", identity: { role: "w" } }); k.start("a");
    expect(k.preempt("a", "x").status).toBe("paused");
  });

  it("restore from a snapshot keeps retry lineage and event history, and the clock option is honoured", () => {
    let t = 1000;
    const k = createAgentProcessKernel({ now: () => t });
    spawnRunning(k, "a"); t = 5000; k.fail("a", "boom");
    const restored = restoreAgentProcessKernel(k.snapshotKernel(), { now: () => 9000 });
    expect(restored.getEvents("a")).toEqual(k.getEvents("a"));
    expect(retryAgentProcessFrom(restored, "a").ref.id).not.toBe("a");
  });

  it("sqlite snapshot store: a save then a fresh handle reads the same snapshot, and empty reads undefined", () => {
    const dbPath = path.join(tmp(), "kernel.db");
    const first = createAgentProcessKernelSqliteSnapshotStore({ databasePath: dbPath });
    expect(first.loadSnapshot()).toBeUndefined();
    const k = createDurableProcessKernel(createAgentProcessKernel(), first);
    k.spawn({ id: "a", identity: { role: "w" } }); k.start("a");
    first.close?.();
    const second = createAgentProcessKernelSqliteSnapshotStore({ databasePath: dbPath });
    const back = restoreAgentProcessKernel(second.loadSnapshot()!);
    expect(back.getProcess("a")!.status).toBe("running");
    second.close?.();
    expect(existsSync(dbPath)).toBe(true);
  });

  it("two kernels over the same file: the later writer's snapshot wins whole (never a merge of both)", () => {
    const file = path.join(tmp(), "kernel.json");
    const a = loadProcessKernel({ snapshotPath: file });
    const b = loadProcessKernel({ snapshotPath: file });
    a.spawn({ id: "from-a", identity: { role: "w" } });
    b.spawn({ id: "from-b", identity: { role: "w" } });
    const ids = loadProcessKernel({ snapshotPath: file }).listProcesses().map((r: AgentProcessRecord) => r.ref.id);
    expect(ids).toEqual(["from-b"]);
  });
});
