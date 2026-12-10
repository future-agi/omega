import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsIdentityStore } from "./fs-stores.js";

let home: string;
let fixture: string;
const children: ChildProcess[] = [];
const user = (id: string) => ({ platform: "slack", platformUserId: id, accountId: `acct-${id}` });

// Run the current source in independent Node processes, not dist (which may be stale).
// Only the three dependency-free runtime modules used by the store are needed.
const runner = `
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const [home, operation, id, pause] = process.argv.slice(2);
const identityFile = path.join(home, "gateway-identity.json");
const releaseFile = path.join(home, "release-a");
const read = fs.readFileSync;
const open = fs.openSync;
let paused = false;
let contended = false;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
fs.readFileSync = function (file, ...args) {
  const value = read.call(this, file, ...args);
  if (file === identityFile && pause === "pause" && !paused) {
    paused = true;
    process.send("loaded");
    const deadline = performance.now() + 10000;
    while (!fs.existsSync(releaseFile)) {
      if (performance.now() >= deadline) throw new Error("Parent did not release reader A");
      Atomics.wait(sleeper, 0, 0, 5);
    }
  }
  return value;
};
fs.openSync = function (file, ...args) {
  try {
    return open.call(this, file, ...args);
  } catch (error) {
    if (file === identityFile + ".lock" && error.code === "EEXIST" && !contended) {
      contended = true;
      process.send("contended");
    }
    throw error;
  }
};
syncBuiltinESMExports();
const { createFsIdentityStore } = await import("./fs-stores.js");
const store = createFsIdentityStore({ OMEGA_HOME: home });
if (operation === "unlink") {
  if (!store.unlink("slack", id)) throw new Error("Expected an existing link to be removed");
} else {
  store.link({ platform: "slack", platformUserId: id, accountId: "acct-" + id });
}
process.send("done", () => process.disconnect());
`;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-identity-race-"));
  fixture = path.join(home, "runtime");
  mkdirSync(fixture);
  writeFileSync(path.join(fixture, "package.json"), '{"type":"module"}');
  for (const name of ["fs-stores", "identity-store", "pairing"]) {
    const source = readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8");
    writeFileSync(path.join(fixture, `${name}.js`), transpileModule(source, {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 }
    }).outputText);
  }
  writeFileSync(path.join(fixture, "runner.mjs"), runner);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }));
  rmSync(home, { recursive: true, force: true });
});

function start(operation: "link" | "unlink", id: string, pause = false) {
  const child = fork(path.join(fixture, "runner.mjs"), [home, operation, id, pause ? "pause" : "run"], {
    execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"]
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const first = new Promise<unknown>((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`Child exited before its first message: ${stderr}`)));
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Child failed (${code ?? signal}): ${stderr}`));
    });
  });
  // A child can fail while the parent is awaiting its peer; still surface it at await done.
  void done.catch(() => undefined);
  return { first, done };
}

async function interleave(aOperation: "link" | "unlink", aId: string, bOperation: "link" | "unlink", bId: string) {
  const a = start(aOperation, aId, true);
  expect(await a.first).toBe("loaded");
  const b = start(bOperation, bId);
  // At BASE, B completes while A holds a stale snapshot. With the fix, B cannot
  // enter the transaction, so release A after observing actual file-lock contention.
  expect(["contended", "done"]).toContain(await b.first);
  writeFileSync(path.join(home, "release-a"), "release");
  await Promise.all([a.done, b.done]);
  expect(existsSync(path.join(home, "gateway-identity.json.lock"))).toBe(false);
}

describe("filesystem identity mutation serialization", () => {
  it("keeps both acknowledged links from independent processes", async () => {
    writeFileSync(path.join(home, "gateway-identity.json"), '{"rows":[]}');
    await interleave("link", "U1", "link", "U2");
    const fresh = createFsIdentityStore({ OMEGA_HOME: home });
    expect(fresh.resolve("slack", "U1")).toBe("acct-U1");
    expect(fresh.resolve("slack", "U2")).toBe("acct-U2");
    expect(fresh.links()).toHaveLength(2);
  }, 15000);

  it("does not let a paused unlink erase a concurrent link", async () => {
    createFsIdentityStore({ OMEGA_HOME: home }).link(user("U1"));
    await interleave("unlink", "U1", "link", "U2");
    const fresh = createFsIdentityStore({ OMEGA_HOME: home });
    expect(fresh.resolve("slack", "U1")).toBeUndefined();
    expect(fresh.resolve("slack", "U2")).toBe("acct-U2");
    expect(fresh.links()).toHaveLength(1);
  }, 15000);

  it("does not let a paused link resurrect a concurrently unlinked user", async () => {
    createFsIdentityStore({ OMEGA_HOME: home }).link(user("U1"));
    await interleave("link", "U2", "unlink", "U1");
    const fresh = createFsIdentityStore({ OMEGA_HOME: home });
    expect(fresh.resolve("slack", "U1")).toBeUndefined();
    expect(fresh.resolve("slack", "U2")).toBe("acct-U2");
    expect(fresh.links()).toHaveLength(1);
  }, 15000);

  it("bounds waiting for an abandoned lock without stealing it or changing rows", () => {
    const store = createFsIdentityStore({ OMEGA_HOME: home });
    store.link(user("U1"));
    const file = path.join(home, "gateway-identity.json");
    const before = readFileSync(file, "utf8");
    const lock = `${file}.lock`;
    writeFileSync(lock, "abandoned", { mode: 0o600 });
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5001);
    expect(() => store.link(user("U2"))).toThrow(/identity store lock/);
    clock.mockRestore();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(lock, "utf8")).toBe("abandoned");
    // Explicit operator recovery once every writer is stopped.
    rmSync(lock);
    store.link(user("U2"));
    expect(store.links()).toHaveLength(2);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("releases the lock after a write failure so another instance can retry", () => {
    const file = path.join(home, "gateway-identity.json");
    mkdirSync(file); // Reading falls back to empty; atomic rename onto a directory fails.
    expect(() => createFsIdentityStore({ OMEGA_HOME: home }).link(user("U1"))).toThrow();
    expect(existsSync(`${file}.lock`)).toBe(false);
    rmSync(file, { recursive: true });
    createFsIdentityStore({ OMEGA_HOME: home }).link(user("U2"));
    expect(createFsIdentityStore({ OMEGA_HOME: home }).resolve("slack", "U2")).toBe("acct-U2");
  });
});
