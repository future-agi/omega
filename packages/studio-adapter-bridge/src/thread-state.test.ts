// A bridge thread's state file: where it lives (the deployment's volume, or the project's .omega/), that its name is
// the thread id's digest, that every write checks the revision it started from, and that a deleted thread leaves a
// marker its process is told about at its next start.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BRIDGE_DEPLOYED_DATA_ROOT, BRIDGE_HISTORY_MAX, BridgeThreadConflict, BridgeThreadStore, bridgeDataRoot, bridgeProcessDataDir, forgetBridgeThread, threadFileOf
} from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = (): string => { const root = mkdtempSync(path.join(tmpdir(), "bridge-threads-")); roots.push(root); return root; };

describe("where bridge state lives", () => {
  it("on the deployment's /data volume in a deployed image, else under the project's .omega/", () => {
    expect(bridgeDataRoot("/srv/omega/app", { OMEGA_DEPLOY_NAME: "support" })).toBe(BRIDGE_DEPLOYED_DATA_ROOT);
    expect(BRIDGE_DEPLOYED_DATA_ROOT).toBe("/data/bridge");
    expect(bridgeDataRoot("/work/support", {})).toBe(path.join("/work/support", ".omega", "bridge"));
    expect(bridgeDataRoot("/work/support", { OMEGA_DEPLOY_NAME: "" })).toBe(path.join("/work/support", ".omega", "bridge"));
    expect(bridgeDataRoot("/work/support", Object.create({ OMEGA_DEPLOY_NAME: "inherited" }) as Record<string, string>)).toBe(path.join("/work/support", ".omega", "bridge"));
    expect(bridgeProcessDataDir("/data/bridge")).toBe(path.join("/data/bridge", "process"));
  });

  it("names a thread's file by its id's sha256, so no thread id can name a path", () => {
    const file = threadFileOf("/data/bridge", "triage", "../../etc/passwd");
    expect(path.dirname(file)).toBe(path.join("/data/bridge", "threads", "triage"));
    expect(path.basename(file)).toMatch(/^[0-9a-f]{64}\.json$/);
    expect(() => threadFileOf("/data/bridge", "../x", "t")).toThrow("is not an entry id");
  });
});

describe("a thread's state", () => {
  it("R17C-MIRROR-COPY-FENCES clones payload and revision under both locks without copying fences or clobbering targets", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    const operation = (store as BridgeThreadStore & { copy?: (source: string, target: string) => void }).copy;
    expect(operation, "R17C-MIRROR-COPY-FENCES: mirror copy operation must exist").toBeTypeOf("function");
    const copy = operation!.bind(store);
    const file = (id: string) => threadFileOf(root, "echo", id);
    store.write("source", 0, { state: "native", previous: { preserved: true }, history: [{ role: "user", content: "one" }] });
    copy("source", "target");
    expect(store.read("target")).toEqual(store.read("source"));
    expect(store.forgotten()).toEqual([]);
    expect(existsSync(`${file("target")}.deleted`)).toBe(false);
    expect(existsSync(`${file("target")}.lock`)).toBe(false);
    store.write("target", 1, { state: "native", previous: null, history: [] });
    expect(store.read("source")?.revision).toBe(1);
    expect(() => copy("source", "target")).toThrow(BridgeThreadConflict);
    expect(store.read("target")?.revision).toBe(2);
    copy("missing", "missing-copy");
    expect(existsSync(file("missing-copy"))).toBe(false);
    writeFileSync(file("corrupt"), "not JSON");
    expect(() => copy("corrupt", "corrupt-copy")).toThrow(BridgeThreadConflict);
    symlinkSync(file("absent"), file("dangling"));
    expect(() => copy("source", "dangling")).toThrow(BridgeThreadConflict);
    for (const id of ["source", "locked-target"]) {
      mkdirSync(`${file(id)}.lock`);
      expect(() => copy("source", "locked-target")).toThrow(BridgeThreadConflict);
      rmSync(`${file(id)}.lock`, { recursive: true });
    }
    forgetBridgeThread(root, "echo", "fenced-target");
    expect(() => copy("source", "fenced-target")).toThrow(BridgeThreadConflict);
    forgetBridgeThread(root, "echo", "source");
    expect(() => copy("source", "new-target")).toThrow(BridgeThreadConflict);
    store.forgot("source");
    expect(() => copy("source", "new-target")).toThrow(BridgeThreadConflict);
    expect(existsSync(file("new-target"))).toBe(false);
    expect(existsSync(`${file("source")}.lock`)).toBe(false);
    expect(store.forgotten()).toEqual(["fenced-target"]);
  });

  it("starts empty, and each write is the next revision from the one its run read", () => {
    const store = new BridgeThreadStore(scratch(), "echo");
    expect(store.read("thread-1")).toBeUndefined();
    const first = store.write("thread-1", 0, { state: "replay", previous: null, history: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] });
    expect(first).toMatchObject({ schema: "omega-bridge-thread/1", entryId: "echo", revision: 1, state: "replay" });
    expect(store.read("thread-1")).toMatchObject({ revision: 1, history: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] });
    expect(store.write("thread-1", 1, { state: "replay", previous: null, history: [] }).revision).toBe(2);
    expect(() => store.write("thread-1", 1, { state: "replay", previous: null, history: [] })).toThrow(BridgeThreadConflict);
    expect(store.read("thread-2")).toBeUndefined();
  });

  it("keeps the newest turns only (a damaged or foreign file is an error: thread-state-persisted.test.ts)", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    const many = Array.from({ length: BRIDGE_HISTORY_MAX + 10 }, (_, index) => ({ role: index % 2 === 0 ? "user" as const : "assistant" as const, content: index }));
    const written = store.write("t", 0, { state: "replay", previous: null, history: many });
    expect(written.history).toHaveLength(BRIDGE_HISTORY_MAX);
    expect(written.history[0]!.content).toBe(10);
  });

  it("goes when its thread is deleted, leaving a marker until the process forgets it", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("thread-1", 0, { state: "save", previous: { count: 1 }, history: [] });
    const file = threadFileOf(root, "echo", "thread-1");
    expect(existsSync(file)).toBe(true);
    forgetBridgeThread(root, "echo", "thread-1");
    expect(existsSync(file)).toBe(false);
    expect(store.forgotten()).toEqual(["thread-1"]);
    expect(readFileSync(file.replace(/\.json$/, ".forget.json"), "utf8")).toContain("thread-1");
    store.forgot("thread-1");
    expect(store.forgotten()).toEqual([]);
    // A thread with no state file is forgotten all the same.
    forgetBridgeThread(root, "echo", "never-ran");
    expect(store.forgotten()).toEqual(["never-ran"]);
  });
});
