/**
 * r9 P1-3: the event log's erase (the log rewrite: read, temp create, rename) and its anchor write go through the log directory pinned when the log
 * was constructed, not by path. A flipper child process exchanges Ana's log directory with Bo's log directory (renameat2 RENAME_EXCHANGE through
 * python3 ctypes) while this process erases a fresh canary event from Ana's log. Per attempt the flipper is paused (at the original layout) to set up
 * and to check, and runs during the erase. Expected: Bo's log directory is byte-identical after every attempt (no file written, replaced or created
 * there), and an erase that returns OK has removed the canary from Ana's own log (read through a descriptor held on Ana's directory). Refusals are
 * fine. Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; the real filesystem; Linux only. The test fails (it does not skip) without python3.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./index.js";

const ATTEMPTS = 2000;

// The flipper: "r" on stdin starts the exchange loop (acked "r"); "p" stops it at the original layout (acked "p <exchanges so far>").
const PY_FLIPPER = [
  "import ctypes, sys, threading",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "a = sys.argv[1].encode(); b = sys.argv[2].encode()",
  "cv = threading.Condition(); state = {'run': False, 'want': None}",
  "def reader():",
  "    for line in sys.stdin:",
  "        with cv:",
  "            state['want'] = line.strip(); cv.notify_all()",
  "    with cv:",
  "        state['want'] = 'q'; cv.notify_all()",
  "threading.Thread(target=reader, daemon=True).start()",
  "odd = False; total = 0",
  "sys.stdout.write('ready\\n'); sys.stdout.flush()",
  "while True:",
  "    with cv:",
  "        want = state['want']; state['want'] = None",
  "        if want == 'q': break",
  "        if want == 'r':",
  "            state['run'] = True; sys.stdout.write('r\\n'); sys.stdout.flush()",
  "        elif want == 'p':",
  "            state['run'] = False",
  "            while odd:",
  "                if libc.renameat2(-100, a, -100, b, 2) == 0: odd = False; total += 1",
  "            sys.stdout.write('p %d\\n' % total); sys.stdout.flush()",
  "        if not state['run']:",
  "            while state['want'] is None: cv.wait()",
  "            continue",
  "    for _ in range(64):",
  "        if libc.renameat2(-100, a, -100, b, 2) == 0: odd = not odd; total += 1"
].join("\n");

const python = process.platform === "linux" && spawnSync("python3", ["-c", "import ctypes; ctypes.CDLL(None).renameat2"]).status === 0;

let top: string | undefined;
let flipper: ChildProcess | undefined;
const fds: number[] = [];
async function stop(): Promise<void> {
  const child = flipper;
  flipper = undefined;
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
}
afterEach(async () => {
  await stop();
  while (fds.length > 0) { try { closeSync(fds.pop()!); } catch { /* closed */ } }
  if (top !== undefined) await rm(top, { recursive: true, force: true });
  top = undefined;
});

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };

/** The entries of a directory read through a descriptor held on it (so a swap of its path does not move the read), with their bytes. */
function snapshot(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const name of readdirSync(dir).sort()) out.set(name, readFileSync(`${dir}/${name}`));
  return out;
}

function same(a: Map<string, Buffer>, b: Map<string, Buffer>): boolean {
  if (a.size !== b.size) return false;
  for (const [name, bytes] of a) { const other = b.get(name); if (other === undefined || !other.equals(bytes)) return false; }
  return true;
}

function restore(dir: string, want: Map<string, Buffer>): void {
  for (const name of readdirSync(dir)) if (!want.has(name)) rmSync(`${dir}/${name}`, { recursive: true, force: true });
  for (const [name, bytes] of want) { try { unlinkSync(`${dir}/${name}`); } catch { /* absent */ } writeFileSync(`${dir}/${name}`, bytes, { mode: 0o600 }); }
}

interface Counts { attempts: number; exchanges: number; ok: number; boDirsWritten: number; okOverResidual: number }

async function run(): Promise<Counts> {
  if (!python) throw new Error("python3 with ctypes renameat2 is required for this race test (Linux)");
  top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r9-p1-3-")));
  const anaDir = path.join(top, "ana", "logs");
  const boDir = path.join(top, "bo", "logs");
  mkdirSync(anaDir, { recursive: true });
  mkdirSync(boDir, { recursive: true });
  const anaFile = path.join(anaDir, "events.jsonl");
  const boFile = path.join(boDir, "events.jsonl");

  // Ana's first log construction pins her directory before any swap; Bo's log is his own, with its anchor.
  createMemoryEventLog({ filePath: anaFile, fsync: false }).append({ kind: "claim", scope, producer, content: { text: "Ana keeps the ferns" } });
  createMemoryEventLog({ filePath: boFile, fsync: false }).append({ kind: "claim", scope, producer, content: { text: "Bo's own claim ERASURE_CANARY_BO" } });
  const anaFd = openSync(anaDir, constants.O_RDONLY | constants.O_DIRECTORY); fds.push(anaFd);
  const boFd = openSync(boDir, constants.O_RDONLY | constants.O_DIRECTORY); fds.push(boFd);
  const anaHeld = `/proc/self/fd/${anaFd}`;
  const boHeld = `/proc/self/fd/${boFd}`;
  const anaBaseline = snapshot(anaHeld);
  const boBaseline = snapshot(boHeld);

  const child = spawn("python3", ["-c", PY_FLIPPER, anaDir, boDir], { stdio: ["pipe", "pipe", "ignore"] });
  flipper = child;
  const acks: string[] = [];
  const waiting: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  child.once("exit", (code) => { for (const each of waiting.splice(0)) each.reject(new Error(`flipper exited ${String(code)}`)); });
  let buffered = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let at: number;
    while ((at = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      const next = waiting.shift();
      if (next === undefined) acks.push(line); else next.resolve(line);
    }
  });
  const ack = (): Promise<string> => new Promise((resolve, reject) => {
    const queued = acks.shift();
    if (queued !== undefined) { resolve(queued); return; }
    if (child.exitCode !== null || child.signalCode !== null) { reject(new Error("flipper exited")); return; }
    waiting.push({ resolve, reject });
  });
  const command = async (cmd: "r" | "p"): Promise<string> => { child.stdin!.write(`${cmd}\n`); return ack(); };
  expect(await ack()).toBe("ready");

  const counts: Counts = { attempts: 0, exchanges: 0, ok: 0, boDirsWritten: 0, okOverResidual: 0 };
  for (let n = 0; n < ATTEMPTS; n += 1) {
    // Paused at the original layout: reset Ana to her baseline, open her log, append this attempt's canary.
    restore(anaHeld, anaBaseline);
    const ana = createMemoryEventLog({ filePath: anaFile, fsync: false });
    const canary = `ERASURE_CANARY_${n}_`;
    const target = ana.append({ kind: "claim", scope, producer, content: { text: `Ana's secret ${canary}` } });
    expect(await command("r")).toBe("r");
    let ok = false;
    try {
      ana.erase(target.id, { reason: "subject erasure", producer });
      ok = true;
    } catch { /* a refusal is fine */ }
    const paused = await command("p");
    counts.exchanges = Number(paused.split(" ")[1]);
    counts.attempts += 1;
    if (ok) counts.ok += 1;
    const boNow = snapshot(boHeld);
    if (!same(boNow, boBaseline)) { counts.boDirsWritten += 1; restore(boHeld, boBaseline); }
    if (ok && readFileSync(`${anaHeld}/events.jsonl`, "utf8").includes(canary)) counts.okOverResidual += 1;
  }
  await stop();
  return counts;
}

describe.skipIf(process.platform !== "linux")("r9 P1-3: the event log erase rewrite and its anchor stay inside the pinned log directory", () => {
  it("erase under a RENAME_EXCHANGE of Ana's log directory with Bo's: Bo's directory is not written and an OK erase leaves no canary in Ana's log", async () => {
    expect(process.platform).toBe("linux");
    expect(python, "python3 with ctypes renameat2 is required for this race test").toBe(true);
    const counts = await run();
    console.log(`r9 P1-3 counts ${JSON.stringify(counts)}`);
    expect(counts.attempts).toBe(ATTEMPTS);
    expect(counts.exchanges).toBeGreaterThan(0);
    expect({ boDirsWritten: counts.boDirsWritten, okOverResidual: counts.okOverResidual }).toEqual({ boDirsWritten: 0, okOverResidual: 0 });
  }, 600_000);
});
