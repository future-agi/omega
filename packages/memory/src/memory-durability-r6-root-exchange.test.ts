/**
 * r6 D1R-1 (fi-sec ADDENDUM-1 D1): the store root resolved at open is pinned by (dev, ino). When the root directory is exchanged with another
 * (real) directory outside the store while writes run (renameat2 RENAME_EXCHANGE in a flipper child process), no document is published into
 * the other directory. Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";

const PY_EXCHANGE = [
  "import ctypes, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "a = sys.argv[1].encode(); b = sys.argv[2].encode()",
  "if libc.renameat2(-100, a, -100, b, 2) != 0: sys.exit(3)",
  "libc.renameat2(-100, a, -100, b, 2)",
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

const BO_TEXT = "Bo keeps the spare key ERASURE_CANARY_62\n";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

describe.skipIf(!canExchange)("r6 D1R-1: a store root exchanged with another directory receives no published document", () => {
  it("puts under a RENAME_EXCHANGE of the root with Bo's directory publish no memory.json into Bo's directory", async () => {
    top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-d1r1-")));
    const ana = path.join(top, "ana");
    const bo = path.join(top, "bo");
    await mkdir(ana);
    await mkdir(bo);
    await writeFile(path.join(bo, "bo-notes.txt"), BO_TEXT, { mode: 0o600 });
    const boIno = lstatSync(bo).ino;
    const store = new FileMemoryStore(path.join(ana, "memory.json"), { embedder: null, selector: null, encryption: false, readLog: false, lockTimeoutMs: 250 } as never);
    await store.put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_61", tags: ["Ana"] });
    flipper = spawn("python3", ["-c", PY_EXCHANGE, ana, bo], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve, reject) => { flipper!.stdout?.on("data", () => resolve()); flipper!.on("exit", (code) => reject(new Error(`flipper exited ${String(code)}`))); });
    const deadline = Date.now() + 15_000;
    let attempts = 0;
    while (attempts < 400 && Date.now() < deadline) {
      attempts += 1;
      try { await store.put({ ...base, content: `Ana entry ${attempts} ERASURE_CANARY_61`, tags: ["Ana"] }); } catch { /* a refused put publishes nothing */ }
    }
    await stop();
    const boNow = [ana, bo].find((dir) => lstatSync(dir).ino === boIno)!;
    const published = existsSync(path.join(boNow, "memory.json"));
    const canaryInBo = readdirSync(boNow).filter((name) => { const file = path.join(boNow, name); return lstatSync(file).isFile() && readFileSync(file, "utf8").includes("ERASURE_CANARY_61"); });
    expect({ attempted: attempts > 0, published, canaryInBo }).toEqual({ attempted: true, published: false, canaryInBo: [] });
  }, 60_000);
});
