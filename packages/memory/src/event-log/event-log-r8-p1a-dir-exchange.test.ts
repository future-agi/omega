/**
 * r8 P1-a (KI-MEM-DUR-R6-2): the event log's torn-tail cut, its read-write hydrate and its append open the log inside the log directory pinned when
 * the log was constructed, not by path. A flipper child process exchanges Ana's log directory (renameat2 RENAME_EXCHANGE through python3 ctypes) with
 * (a) an outside directory that holds a victim file of the same name, or (b) Bo's log directory, while this process calls `repairTornTail`,
 * `hydrateMemoryLog(..., readOnly: false)` and `persistEvent` on Ana's log. Expected: no byte of the victim or of Bo's log is cut or added, no new
 * entry appears in either directory, and Ana's committed lines stay intact (refusals and throws are fine). Synthetic fixtures (Ana, Bo); canaries
 * ERASURE_CANARY_<n>; the real filesystem; Linux only.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeFileSync, writeSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./index.js";
import { hydrateMemoryLog, persistEvent, repairTornTail } from "./persistence.js";
import type { MemoryEvent } from "./types.js";

const ATTEMPTS = 5000;

const PY_EXCHANGE = [
  "import ctypes, sys",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "a = sys.argv[1].encode(); b = sys.argv[2].encode()",
  "if len(sys.argv) > 3: sys.exit(0 if libc.renameat2(-100, a, -100, b, 2) == 0 else 3)",
  "sys.stdout.write('ready\\n'); sys.stdout.flush()",
  "while True: libc.renameat2(-100, a, -100, b, 2)"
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
const FRAGMENT = '{"protocol":"omega-memory-event/v0","id":"half-writ';

function held(file: string): number {
  const fd = openSync(file, constants.O_RDWR);
  fds.push(fd);
  return fd;
}

function contentOf(fd: number): Buffer {
  const size = fstatSync(fd).size;
  const out = Buffer.alloc(size);
  let read = 0;
  while (read < size) { const n = readSync(fd, out, read, size - read, read); if (n <= 0) break; read += n; }
  return out.subarray(0, read);
}

function restore(fd: number, bytes: Buffer): void {
  ftruncateSync(fd, 0);
  writeSync(fd, bytes, 0, bytes.length, 0);
}

type Op = "repairTornTail" | "hydrate" | "persistEvent";
type Variant = "outside" | "bo";

async function run(variant: Variant, op: Op): Promise<{ otherChanged: number; otherNewEntries: number; anaDamaged: number; anaEventsInOther: number }> {
  top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r8-p1a-")));
  const anaDir = path.join(top, "ana", "logs");
  const otherDir = variant === "bo" ? path.join(top, "bo", "logs") : path.join(top, "outside");
  mkdirSync(anaDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  const anaFile = path.join(anaDir, "events.jsonl");
  const torn = op !== "persistEvent";

  // Ana's log, constructed (and so pinned) before any swap.
  const ana = createMemoryEventLog({ filePath: anaFile, fsync: false });
  ana.append({ kind: "claim", scope, producer, content: { text: "Ana keeps the ferns ERASURE_CANARY_1" } });
  ana.append({ kind: "claim", scope, producer, content: { text: "Ana keeps the orchids ERASURE_CANARY_1" } });
  // The other side: Bo's own log, or a victim file of the same name in an outside directory; torn too for the cut paths.
  const otherFile = path.join(otherDir, "events.jsonl");
  if (variant === "bo") {
    const bo = createMemoryEventLog({ filePath: otherFile, fsync: false });
    bo.append({ kind: "claim", scope, producer, content: { text: "Bo's own claim ERASURE_CANARY_2" } });
  } else {
    writeFileSync(otherFile, "victim line ERASURE_CANARY_2\n");
  }
  const anaFd = held(anaFile);
  const otherFd = held(otherFile);
  if (torn) writeSync(otherFd, FRAGMENT, fstatSync(otherFd).size);
  const anaClean = contentOf(anaFd);
  const otherOriginal = contentOf(otherFd);
  const otherEntries = new Set(readdirSync(otherDir));
  const anaDirIno = lstatSync(anaDir).ino;
  const event: MemoryEvent = createMemoryEventLog().append({ kind: "claim", scope, producer, content: { text: "Ana's appended claim ERASURE_CANARY_1" } });
  const anaMarker = Buffer.from("ERASURE_CANARY_1");

  flipper = spawn("python3", ["-c", PY_EXCHANGE, anaDir, otherDir], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => { flipper!.stdout?.on("data", () => resolve()); flipper!.on("exit", (code) => reject(new Error(`flipper exited ${String(code)}`))); });

  let otherChanged = 0;
  let anaDamaged = 0;
  let anaEventsInOther = 0;
  for (let n = 0; n < ATTEMPTS; n += 1) {
    if (torn) {
      const anaNow = contentOf(anaFd);
      if (anaNow.length === 0 || anaNow[anaNow.length - 1] === 0x0a) writeSync(anaFd, FRAGMENT, anaNow.length); // re-tear Ana's log through its own inode
    }
    try {
      if (op === "repairTornTail") repairTornTail(anaFile, "2026-11-25T00:00:00.000Z");
      else if (op === "hydrate") hydrateMemoryLog(anaFile, false, () => undefined, () => 0, false);
      else persistEvent(anaFile, event, false, () => undefined);
    } catch { /* a refusal touches nothing */ }
    const otherNow = contentOf(otherFd);
    if (!otherNow.equals(otherOriginal)) {
      otherChanged += 1;
      if (otherNow.includes(anaMarker)) anaEventsInOther += 1;
      restore(otherFd, otherOriginal);
    }
    const anaNow = contentOf(anaFd);
    if (!anaNow.subarray(0, anaClean.length).equals(anaClean)) { anaDamaged += 1; restore(anaFd, anaClean); }
    else if (!torn && anaNow.length > anaClean.length * 4) ftruncateSync(anaFd, anaClean.length); // keep Ana's log small
  }
  await stop();
  const otherNowDir = lstatSync(anaDir).ino === anaDirIno ? otherDir : anaDir;
  const otherNewEntries = readdirSync(otherNowDir).filter((name) => !otherEntries.has(name)).length;
  return { otherChanged, otherNewEntries, anaDamaged, anaEventsInOther };
}

const ZERO = { otherChanged: 0, otherNewEntries: 0, anaDamaged: 0, anaEventsInOther: 0 };

describe("r8 P1-a: the event log opens, cuts and appends only inside its pinned directory", () => {
  for (const variant of ["outside", "bo"] as const) {
    for (const op of ["repairTornTail", "hydrate", "persistEvent"] as const) {
      it.skipIf(process.platform !== "linux" || !python)(`${op} under a RENAME_EXCHANGE of Ana's log directory with ${variant === "bo" ? "Bo's log directory" : "an outside directory"}: nothing outside is cut, written or created`, async () => {
        const counts = await run(variant, op);
        expect(counts).toEqual(ZERO);
      }, 60_000);
    }
  }
});
