// Real filesystem regressions. The cloud runner must build dist/ from the same revision before running these tests.
// Child barriers stop at publication/unlink boundaries, not at guessed timing intervals. No production test hooks.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge } from "./kind.js";
import { BridgeThreadConflict, BridgeThreadStore, forgetBridgeThread, threadFileOf } from "./thread-state.js";

const BUILT = new URL("../dist/thread-state.js", import.meta.url).href;
const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];
const stops: (() => void)[] = [];
const next = { state: "save" as const, previous: { count: 1 }, history: [] };
const scratch = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-delete-fence-"));
  roots.push(root);
  return root;
};
const pending = (root: string): string => threadFileOf(root, "echo", "gone").replace(/\.json$/, ".forget.json");
const legacy = (root: string, content = JSON.stringify({ threadId: "gone" })): void => {
  mkdirSync(path.dirname(pending(root)), { recursive: true });
  writeFileSync(pending(root), content);
};

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// This string executes only in cloud test children. Patch builtin exports before importing the exact built store.
const CHILD = String.raw`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [moduleUrl, root, operation, hook] = process.argv.slice(1);
const { createHash } = await import("node:crypto");
const file = root + "/threads/echo/" + createHash("sha256").update("gone").digest("hex") + ".json";
const marker = file.replace(/\.json$/, ".forget.json");
const gate = root + "/release";
const pause = () => {
  fs.writeSync(1, "barrier\n");
  const until = Date.now() + 15000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(gate)) {
    if (Date.now() > until) throw new Error("test publication barrier timed out");
    Atomics.wait(sleeper, 0, 0, 10);
  }
};
const fail = () => { throw Object.assign(new Error("injected filesystem failure"), { code: "EIO" }); };
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to === file && hook === "state") pause();
  if (to === marker && hook === "fail-pending") fail();
  return rename(from, to);
};
const remove = fs.rmSync;
fs.rmSync = (target, options) => {
  if (target === file && hook === "unlink") pause();
  if (target === file && hook === "fail-unlink") fail();
  const result = remove(target, options);
  if (target === marker && hook === "after-ack") pause();
  return result;
};
const mkdir = fs.mkdirSync;
fs.mkdirSync = (target, options) => {
  if (target === file + ".deleted" && hook === "fail-fence") fail();
  return mkdir(target, options);
};
const lstat = fs.lstatSync;
fs.lstatSync = (target, options) => {
  if (target === marker && hook === "unreadable") {
    throw Object.assign(new Error("injected unreadable marker"), { code: "EACCES" });
  }
  return lstat(target, options);
};
syncBuiltinESMExports();
const { BridgeThreadStore, forgetBridgeThread } = await import(moduleUrl);
const store = new BridgeThreadStore(root, "echo");
try {
  if (operation === "write") store.write("gone", 0, { state: "save", previous: 2, history: [] });
  else if (operation === "forget") forgetBridgeThread(root, "echo", "gone");
  else if (operation === "ack") store.forgot("gone");
  else throw new Error("unknown child operation");
  fs.writeSync(1, JSON.stringify({ ok: true }) + "\n");
} catch (error) {
  fs.writeSync(1, JSON.stringify({ ok: false, name: error.name, message: error.message, code: error.code }) + "\n");
}
`;

type ChildResult = { ok: boolean; name?: string; message?: string; code?: string };
function worker(root: string, operation: "write" | "forget" | "ack", hook = "") {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD, BUILT, root, operation, hook], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  let output = "";
  let errors = "";
  let atBarrier: () => void = () => undefined;
  let barrierFailed: (error: Error) => void = () => undefined;
  const barrier = new Promise<void>((resolve, reject) => { atBarrier = resolve; barrierFailed = reject; });
  void barrier.catch(() => undefined);
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    output += chunk;
    if (output.includes("barrier\n")) atBarrier();
  });
  child.stderr!.on("data", (chunk: string) => { errors += chunk; });
  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once("error", (error) => { barrierFailed(error); reject(error); });
    child.once("close", (code, signal) => {
      barrierFailed(new Error(`child closed before barrier: ${String(code)} ${String(signal)} ${errors}`));
      if (code !== 0) { reject(new Error(`child failed: ${String(code)} ${String(signal)} ${errors}`)); return; }
      try { resolve(JSON.parse(output.trim().split("\n").at(-1)!) as ChildResult); }
      catch (error) { reject(error); }
    });
  });
  void result.catch(() => undefined);
  return { child, barrier, result, release: () => writeFileSync(path.join(root, "release"), "continue") };
}

async function bridge(root: string) {
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE], cwd: root, env: [] },
    root, dataRoot: root, environment: { PATH: process.env.PATH ?? "/usr/bin" }, timeoutMs: 20_000, output: () => undefined
  });
  if (!started.ok) throw new Error(started.loadError.message);
  stops.push(() => started.process.stop());
  return started.values.find((value) => value.entry.id === "echo")!;
}

describe("permanent bridge thread deletion", () => {
  it.each(["save", "replay", "native"] as const)("rejects revision-zero writes after delete-before-first-write (%s)", (state) => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    forgetBridgeThread(root, "echo", "gone");
    expect(() => store.write("gone", 0, { ...next, state })).toThrow(/deleted/i);
    expect(store.read("gone")).toBeUndefined();
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
  });

  it("rejects both prior-revision completion and revision-zero retry as deleted", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    const before = store.write("gone", 0, next);
    forgetBridgeThread(root, "echo", "gone");
    expect(() => store.write("gone", before.revision, next)).toThrow(/deleted/i);
    expect(() => store.write("gone", 0, next)).toThrow(BridgeThreadConflict);
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
  });

  it("keeps the fence after acknowledgement across fresh stores and a fresh process", async () => {
    const root = scratch();
    forgetBridgeThread(root, "echo", "gone");
    new BridgeThreadStore(root, "echo").forgot("gone");
    const fresh = new BridgeThreadStore(root, "echo");
    expect(fresh.forgotten()).toEqual([]);
    expect(() => fresh.write("gone", 0, next)).toThrow(/deleted/i);
    expect(await worker(root, "write").result).toMatchObject({ ok: false, name: "BridgeThreadConflict", message: expect.stringMatching(/deleted/i) });
    expect(fresh.read("gone")).toBeUndefined();
  });

  it("migrates a legacy pending marker before acknowledgement and hides residual state", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("gone", 0, next);
    legacy(root);
    expect(store.forgotten()).toEqual(["gone"]);
    expect(store.read("gone")).toBeUndefined();
    expect(() => store.write("gone", 1, next)).toThrow(/deleted/i);
    store.forgot("gone");
    expect(existsSync(pending(root))).toBe(false);
    expect(new BridgeThreadStore(root, "echo").read("gone")).toBeUndefined();
    expect(() => new BridgeThreadStore(root, "echo").write("gone", 0, next)).toThrow(/deleted/i);
    expect(() => store.write("gone", 1, next)).toThrow(/deleted/i);
  });

  it.each(["", "{broken", "{}"])("fails closed on corrupt pending marker %j", (content) => {
    const root = scratch();
    legacy(root, content);
    const store = new BridgeThreadStore(root, "echo");
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
    expect(store.read("gone")).toBeUndefined();
    expect(existsSync(pending(root))).toBe(true);
  });

  it("fails closed when a pending marker is a directory or a dangling symlink", () => {
    const root = scratch();
    mkdirSync(pending(root), { recursive: true });
    const store = new BridgeThreadStore(root, "echo");
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
    rmSync(pending(root), { recursive: true });
    symlinkSync("missing-marker", pending(root));
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
  });

  it("propagates unreadable-marker errors rather than allowing writes", async () => {
    const root = scratch();
    legacy(root);
    expect(await worker(root, "write", "unreadable").result).toMatchObject({ ok: false, code: "EACCES" });
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
  });

  it("leaves other threads and entries writable with their original revision checks", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    const other = new BridgeThreadStore(root, "other");
    store.write("live", 0, next);
    other.write("gone", 0, next);
    forgetBridgeThread(root, "echo", "gone");
    store.forgot("gone");
    expect(store.write("live", 1, next).revision).toBe(2);
    expect(other.write("gone", 1, next).revision).toBe(2);
    expect(() => store.write("live", 1, next)).toThrow(BridgeThreadConflict);
    expect(other.read("gone")?.revision).toBe(2);
  });

  it("does not delete a live identity when acknowledging no pending deletion", () => {
    const store = new BridgeThreadStore(scratch(), "echo");
    store.write("live", 0, next);
    store.forgot("live");
    expect(store.write("live", 1, next).revision).toBe(2);
  });

  it("preserves the fence after real startup remote acknowledgement", async () => {
    const root = scratch();
    forgetBridgeThread(root, "echo", "gone");
    const value = await bridge(root);
    expect(readFileSync(path.join(root, "process", "forgotten.json"), "utf8")).toContain('"gone"');
    expect(value.threads.forgotten()).toEqual([]);
    expect(() => value.threads.write("gone", 0, next)).toThrow(/deleted/i);
    expect(await worker(root, "write").result).toMatchObject({ ok: false, name: "BridgeThreadConflict" });
  }, 30_000);

  it("fails a real first turn whose final state arrives after deletion", async () => {
    const root = scratch();
    const value = await bridge(root);
    const body = bridgeEntryKind.load(value);
    let deleted = false;
    const output = await body.fixture.app.runWorkflow(body.workflow, "first turn", {
      sessionId: "gone",
      onEvent: (event) => {
        if (event.kind === "workflow.model.stream" && !deleted) {
          forgetBridgeThread(root, "echo", "gone");
          deleted = true;
        }
      }
    });
    expect(deleted).toBe(true);
    expect(output.status).toBe("failed");
    expect(output.output).toEqual({ error: expect.stringMatching(/deleted/i) });
    expect(value.threads.read("gone")).toBeUndefined();
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
  }, 30_000);
});

describe("cross-process deletion publication", () => {
  it("refuses delete during paused state publication, then deletes successfully on retry", async () => {
    const root = scratch();
    const active = worker(root, "write", "state");
    try {
      await active.barrier;
      expect(() => forgetBridgeThread(root, "echo", "gone")).toThrow(/busy|lock/i);
      expect(existsSync(pending(root))).toBe(false);
    } finally { active.release(); await active.result; }
    expect(await active.result).toEqual({ ok: true });
    forgetBridgeThread(root, "echo", "gone");
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
    expect(await worker(root, "write").result).toMatchObject({ ok: false, name: "BridgeThreadConflict" });
  }, 25_000);

  it("publishes pending work and hides state before unlink while excluding write and ack", async () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("gone", 0, next);
    const active = worker(root, "forget", "unlink");
    try {
      await active.barrier;
      expect(store.forgotten()).toEqual(["gone"]);
      expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(true);
      expect(store.read("gone")).toBeUndefined();
      expect(() => store.write("gone", 1, next)).toThrow(BridgeThreadConflict);
      expect(() => store.forgot("gone")).toThrow(/busy|lock/i);
    } finally { active.release(); await active.result; }
    expect(await active.result).toEqual({ ok: true });
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
    store.forgot("gone");
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
  }, 25_000);

  it("keeps a migrated legacy fence visible while ack has removed its pending marker", async () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("gone", 0, next);
    legacy(root);
    const active = worker(root, "ack", "after-ack");
    try {
      await active.barrier;
      expect(existsSync(pending(root))).toBe(false);
      expect(store.read("gone")).toBeUndefined();
      expect(() => store.write("gone", 1, next)).toThrow(BridgeThreadConflict);
      expect(() => forgetBridgeThread(root, "echo", "gone")).toThrow(/busy|lock/i);
    } finally { active.release(); await active.result; }
    expect(await active.result).toEqual({ ok: true });
    expect(() => store.write("gone", 1, next)).toThrow(/deleted/i);
  }, 25_000);

  it("does not steal a stale lock for write, delete or ack", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    legacy(root);
    const lock = `${threadFileOf(root, "echo", "gone")}.lock`;
    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    expect(() => store.write("gone", 0, next)).toThrow(/busy|lock/i);
    expect(() => forgetBridgeThread(root, "echo", "gone")).toThrow(/busy|lock/i);
    expect(() => store.forgot("gone")).toThrow(/busy|lock/i);
    expect(existsSync(lock)).toBe(true);
    expect(store.forgotten()).toEqual(["gone"]);
    expect(store.write("other", 0, next).revision).toBe(1);
  });

  it("leaves a killed writer lock fail-closed without claiming deletion succeeded", async () => {
    const root = scratch();
    const active = worker(root, "write", "state");
    await active.barrier;
    active.child.kill("SIGKILL");
    await expect(active.result).rejects.toThrow(/child failed/);
    expect(() => forgetBridgeThread(root, "echo", "gone")).toThrow(/busy|lock/i);
    expect(() => new BridgeThreadStore(root, "echo").write("gone", 0, next)).toThrow(/busy|lock/i);
    expect(existsSync(pending(root))).toBe(false);
  }, 25_000);

  it("retains startup retry work when acknowledgement encounters a busy lock", async () => {
    const root = scratch();
    forgetBridgeThread(root, "echo", "gone");
    const lock = `${threadFileOf(root, "echo", "gone")}.lock`;
    mkdirSync(lock);
    const value = await bridge(root);
    expect(readFileSync(path.join(root, "process", "forgotten.json"), "utf8")).toContain('"gone"');
    expect(value.threads.forgotten()).toEqual(["gone"]);
    expect(() => value.threads.write("gone", 0, next)).toThrow(BridgeThreadConflict);
    rmSync(lock, { recursive: true }); // Test-created lock only; no live owner.
    value.threads.forgot("gone");
    expect(value.threads.forgotten()).toEqual([]);
    expect(() => value.threads.write("gone", 0, next)).toThrow(/deleted/i);
  }, 30_000);

  it("preserves state and reports failure if pending publication fails", async () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("gone", 0, next);
    expect(await worker(root, "forget", "fail-pending").result).toMatchObject({ ok: false, code: "EIO" });
    expect(store.read("gone")?.revision).toBe(1);
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(true);
    expect(store.write("gone", 1, next).revision).toBe(2);
  });

  it("retains deletion and retry work if unlink fails and completes on retry", async () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("gone", 0, next);
    expect(await worker(root, "forget", "fail-unlink").result).toMatchObject({ ok: false, code: "EIO" });
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(true);
    expect(store.read("gone")).toBeUndefined();
    expect(store.forgotten()).toEqual(["gone"]);
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
    forgetBridgeThread(root, "echo", "gone");
    expect(existsSync(threadFileOf(root, "echo", "gone"))).toBe(false);
  });

  it("does not remove legacy retry work when permanent fence migration fails", async () => {
    const root = scratch();
    legacy(root);
    expect(await worker(root, "ack", "fail-fence").result).toMatchObject({ ok: false, code: "EIO" });
    const store = new BridgeThreadStore(root, "echo");
    expect(store.forgotten()).toEqual(["gone"]);
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
    store.forgot("gone");
    expect(store.forgotten()).toEqual([]);
    expect(() => store.write("gone", 0, next)).toThrow(/deleted/i);
  });
});
