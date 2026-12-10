import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createManagedMemoryStore, type GrantOpRecord } from "./service/store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./service/types.js";
import { truncateStoreFileSync } from "./store-file-write.js";

// r6 P1-2 (fi-sec ADDENDUM-1 D1): a store write, truncate or read lands in no directory outside the store root, also when a
// PARENT directory of the file is exchanged with a link to an outside directory while the call runs. O_NOFOLLOW covers the
// last component only. A flipper child process exchanges the store directory with a symlink to an outside directory in a
// tight loop (renameat2 RENAME_EXCHANGE through python3 ctypes, or a rename/symlink loop in node when that is missing)
// while this process appends, loads and truncates. Synthetic fixtures; the real filesystem.

const ATTEMPTS = 5000;

const PY_EXCHANGE = [
  "import ctypes, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "a = sys.argv[1].encode(); b = sys.argv[2].encode()",
  "if libc.renameat2(-100, a, -100, b, 2) != 0: sys.exit(3)",
  "libc.renameat2(-100, a, -100, b, 2)",
  "sys.stdout.write('ready\\n'); sys.stdout.flush()",
  "while True: libc.renameat2(-100, a, -100, b, 2)"
].join("\n");

const NODE_FLIP = [
  "const fs = require('node:fs');",
  "const [dir, link, outside] = process.argv.slice(1);",
  "process.stdout.write('ready\\n');",
  "for (;;) { try { fs.renameSync(dir, dir + '.real'); fs.symlinkSync(outside, dir); fs.unlinkSync(dir); fs.renameSync(dir + '.real', dir); } catch {} }"
].join("\n");

function canExchange(scratch: string): boolean {
  const a = join(scratch, "probe-a");
  const b = join(scratch, "probe-b");
  mkdirSync(a);
  symlinkSync(scratch, b);
  const probe = spawnSync("python3", ["-c", "import ctypes, sys\nlibc = ctypes.CDLL(None, use_errno=True)\nsys.exit(0 if libc.renameat2(-100, sys.argv[1].encode(), -100, sys.argv[2].encode(), 2) == 0 else 1)", a, b]);
  rmSync(a, { recursive: true, force: true });
  rmSync(b, { recursive: true, force: true });
  return probe.status === 0;
}

/** Start the flipper: `dir` (a real directory) and `link` (a symlink to `outside`) trade places in a loop. Resolves once it runs. */
async function startFlipper(scratch: string, dir: string, link: string, outside: string): Promise<ChildProcess> {
  symlinkSync(outside, link);
  const child = canExchange(scratch)
    ? spawn("python3", ["-c", PY_EXCHANGE, dir, link], { stdio: ["ignore", "pipe", "ignore"] })
    : spawn(process.execPath, ["-e", NODE_FLIP, dir, link, outside], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", () => resolve());
    child.on("exit", (code) => reject(new Error(`flipper exited ${String(code)}`)));
  });
  return child;
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
}

let scratch: string | undefined;
let flipper: ChildProcess | undefined;
afterEach(async () => {
  await stop(flipper);
  flipper = undefined;
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function grant(principalId: string, n: number): GrantOpRecord {
  return { protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "grant", node: "/org/team", principalId, rights: ["read"], by: `${principalId}-${n}`, at: "2026-11-25T00:00:00.000Z" };
}

function lines(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0).length : 0;
}

describe("r6 P1-2: a parent-directory swap does not redirect a store open", () => {
  it("the service log: no Ana grant lands in Bo's log, Ana loads no Bo grant, Bo loads no Ana grant", async () => {
    scratch = mkdtempSync(join(tmpdir(), "omega-r6-p12-svc-"));
    const ana = join(scratch, "ana");
    const bo = join(scratch, "bo");
    const anaStore = createManagedMemoryStore({ rootDir: ana });
    const boStore = createManagedMemoryStore({ rootDir: bo });
    anaStore.appendGrantOp(grant("ana", 0));
    boStore.appendGrantOp(grant("bo", 0));
    boStore.appendGrantOp(grant("bo", 1));
    const boLog = join(bo, "memory-service", "grants.jsonl");
    const boBefore = lines(boLog);
    flipper = await startFlipper(scratch, join(ana, "memory-service"), join(ana, "swap"), join(bo, "memory-service"));
    let crossLoaded = 0;
    for (let n = 1; n <= ATTEMPTS; n += 1) {
      try { anaStore.appendGrantOp(grant("ana", n)); } catch { /* a refused append writes nothing */ }
      if (n % 10 === 0) {
        try { crossLoaded += anaStore.loadGrantOps().filter((op) => op.principalId !== "ana").length; } catch { /* a refused load loads nothing */ }
      }
    }
    await stop(flipper);
    flipper = undefined;
    const boLoadedAna = boStore.loadGrantOps().filter((op) => op.principalId !== "bo").length;
    expect({ outsideLines: lines(boLog) - boBefore, crossLoaded, boLoadedAna }).toEqual({ outsideLines: 0, crossLoaded: 0, boLoadedAna: 0 });
  }, 60_000);

  it("the store truncate: no file outside the store is cut", async () => {
    scratch = mkdtempSync(join(tmpdir(), "omega-r6-p12-trunc-"));
    const logs = join(scratch, "root", "logs");
    const outside = join(scratch, "outside");
    mkdirSync(logs, { recursive: true });
    mkdirSync(outside);
    const body = `${"x".repeat(99)}\n`;
    writeFileSync(join(logs, "log.jsonl"), body);
    writeFileSync(join(outside, "log.jsonl"), body);
    truncateStoreFileSync(join(logs, "log.jsonl"), 100); // first use, before any swap
    flipper = await startFlipper(scratch, logs, join(scratch, "root", "swap"), outside);
    for (let n = 0; n < ATTEMPTS; n += 1) {
      try { truncateStoreFileSync(join(logs, "log.jsonl"), 10); } catch { /* a refused truncate cuts nothing */ }
    }
    await stop(flipper);
    flipper = undefined;
    expect(statSync(join(outside, "log.jsonl")).size).toBe(100);
  }, 60_000);
});
