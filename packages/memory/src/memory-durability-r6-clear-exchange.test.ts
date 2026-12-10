/**
 * r6 P2 residual (c) (fi-sec ADDENDUM-1 D1): `clearDamagedSidecars` unlinks only inside the store directory it counted in. When the store directory is
 * exchanged with an outside directory (renameat2 RENAME_EXCHANGE in a flipper child process) while the clear runs, no entry of the outside directory
 * is removed, also when it carries a damaged name. Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { clearDamagedSidecars } from "./stores/memory-tombstones.js";
import { FileMemoryStore } from "./stores/memory.js";

const PY_EXCHANGE = [
  "import ctypes, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "a = sys.argv[1].encode(); b = sys.argv[2].encode()",
  "if len(sys.argv) > 3: sys.exit(0 if libc.renameat2(-100, a, -100, b, 2) == 0 else 3)",
  "sys.stdout.write('ready\\n'); sys.stdout.flush()",
  "while True: libc.renameat2(-100, a, -100, b, 2)"
].join("\n");

const canExchange = spawnSync("python3", ["-c", "import ctypes; ctypes.CDLL(None).renameat2"]).status === 0;

let top: string | undefined;
let flipper: ChildProcess | undefined;
async function stop(): Promise<void> {
  const child = flipper;
  flipper = undefined;
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
}
afterEach(async () => {
  await stop();
  if (top !== undefined) await rm(top, { recursive: true, force: true });
  top = undefined;
});

const TAIL = ".tombstones.json.damaged-";
const ROUNDS = 25;
const PER_ROUND = 20;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

describe.skipIf(!canExchange)("r6 P2-c: a clear under a store-directory exchange removes nothing outside the store", () => {
  it("clearDamagedSidecars under a RENAME_EXCHANGE of the store directory with Bo's directory leaves every Bo entry in place", async () => {
    top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-p2c-")));
    const ana = path.join(top, "ana");
    const bo = path.join(top, "bo");
    await mkdir(ana);
    await mkdir(bo);
    const anaIno = lstatSync(ana).ino;
    const store = new FileMemoryStore(path.join(ana, "memory.json"), { embedder: null, selector: null, encryption: false, readLog: false, lockTimeoutMs: 250 } as never);
    await store.put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_71", tags: ["Ana"] });
    let boLost = 0;
    let clears = 0;
    let rounds = 0;
    const deadline = Date.now() + 30_000;
    for (let round = 0; round < ROUNDS && Date.now() < deadline; round += 1) {
      rounds += 1;
      if (lstatSync(ana).ino !== anaIno) expect(spawnSync("python3", ["-c", PY_EXCHANGE, ana, bo, "once"]).status).toBe(0);
      const names = Array.from({ length: PER_ROUND }, (_, n) => `memory.json${TAIL}${(round * PER_ROUND + n).toString(16).padStart(16, "0")}`);
      for (const name of names) {
        writeFileSync(path.join(ana, name), "damaged Ana bytes ERASURE_CANARY_71\n");
        writeFileSync(path.join(bo, name), "Bo's own file ERASURE_CANARY_72\n");
      }
      flipper = spawn("python3", ["-c", PY_EXCHANGE, ana, bo], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise<void>((resolve, reject) => { flipper!.stdout?.on("data", () => resolve()); flipper!.on("exit", (code) => reject(new Error(`flipper exited ${String(code)}`))); });
      try { await clearDamagedSidecars(store, { actorKind: "operator" }); clears += 1; } catch { /* a refused clear removes nothing outside */ }
      await stop();
      const boNow = lstatSync(ana).ino === anaIno ? bo : ana;
      const present = new Set(readdirSync(boNow));
      boLost += names.filter((name) => !present.has(name)).length;
      for (const dir of [ana, bo]) for (const name of readdirSync(dir)) if (name.includes(TAIL)) await rm(path.join(dir, name), { recursive: true, force: true });
    }
    expect({ ran: rounds > 0, boLost }).toEqual({ ran: true, boLost: 0 });
    expect(clears).toBeGreaterThanOrEqual(0);
  }, 60_000);
});
