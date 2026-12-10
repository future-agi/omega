/**
 * R6 durability line, F-B (P2, fi-security I5): the erase checked the document's link count at the start of each locked step and at the receipt.
 * A process that hardlinks the document after that check and before the step's rename keeps the old inode (with the erased text) under its
 * own name, and the publish listener re-pinned the new inode: the receipt said verified over a residual. A separate child process races the
 * erase here: it spins on the store directory and, as soon as a document write temp (`<doc>.<pid>.<n>.<hex>.tmp`) appears, hardlinks the
 * document to another name. No round may end with a verified receipt while the canary is reachable in a file of the directory.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const CANARY = "ERASURE_CANARY_81";
const ANA = `Ana waters the ferns ${CANARY}`;
const BO = "Bo keeps the spare key ERASURE_CANARY_82";
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const ROUNDS = 20;

/** The racing hardlinker: prints "ready", spins on the directory, and links the document to `link` once a document write temp shows up. */
const LINKER = `
import { linkSync, readdirSync } from "node:fs";
import path from "node:path";
const [dir, doc, link] = process.argv.slice(2);
const temp = /^memory\\.json\\.\\d+\\.\\d+\\.[0-9a-f]+\\.tmp$/;
process.stdout.write("ready\\n");
const deadline = Date.now() + 20000;
let linked = "none";
while (Date.now() < deadline) {
  let names;
  try { names = readdirSync(dir); } catch { break; }
  if (names.some((name) => temp.test(name))) {
    try { linkSync(path.join(dir, doc), path.join(dir, link)); linked = "linked"; } catch (error) { linked = "failed:" + error.code; }
    break;
  }
}
process.stdout.write(linked + "\\n");
`;

interface Linker { readonly ready: Promise<void>; readonly done: Promise<string>; stop(): void }

function startLinker(script: string, dir: string, link: string): Linker {
  const child = spawn(process.execPath, [script, dir, "memory.json", link], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  let markReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { out += chunk; if (out.includes("ready\n")) markReady(); });
  const done = new Promise<string>((resolve) => child.on("exit", () => { markReady(); resolve(out.replace("ready\n", "").trim()); }));
  return { ready, done, stop: () => { child.kill("SIGKILL"); } };
}

/** Every regular file of `dir` whose bytes hold `needle`. */
function filesHolding(dir: string, needle: string): string[] {
  return readdirSync(dir).filter((name) => {
    const file = path.join(dir, name);
    try { return statSync(file).isFile() && readFileSync(file).includes(needle); } catch { return false; }
  });
}

describe("R6 F-B: a hardlink made between a locked step's check and its rename leaves the receipt unverified", () => {
  it(`over ${ROUNDS} rounds against a racing hardlinker, no receipt says verified while the canary is reachable in the store directory`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-r6-fb-race-"));
    dirs.push(root);
    const script = path.join(root, "linker.mjs");
    await writeFile(script, LINKER, { mode: 0o600 });
    const rounds: { readonly linked: string; readonly verified: boolean; readonly reason: unknown; readonly reachable: string[]; readonly oldInode: boolean }[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const dir = path.join(root, `r${round}`);
      const file = path.join(dir, "memory.json");
      const store = new FileMemoryStore(file, { embedder: null, encryption: false, readLog: false } as never);
      const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
      await store.put({ ...base, content: BO, tags: ["Bo"] });
      const link = `held-${round}.json`;
      const linker = startLinker(script, dir, link);
      try {
        await linker.ready;
        const receipt = await verifiablyDeleteMemory(store, ana.id, FAST);
        const linked = await linker.done;
        const reachable = filesHolding(dir, CANARY);
        let oldInode = false;
        try { oldInode = statSync(path.join(dir, link)).ino !== statSync(file).ino; } catch { /* no link was made */ }
        rounds.push({ linked, verified: receipt.verified, reason: (receipt as { physicalResidualReason?: unknown }).physicalResidualReason, reachable, oldInode });
      } finally { linker.stop(); }
    }
    const raced = rounds.filter((round) => round.oldInode);
    expect(raced.length, "the hardlinker reached the old inode (linked before the rename) in at least one round").toBeGreaterThan(0);
    const unsafe = rounds.filter((round) => round.verified && round.reachable.length > 0);
    expect(unsafe.length, "rounds whose receipt said verified while the canary was reachable in the store directory").toBe(0);
    for (const round of raced) {
      expect(round.verified, "a round whose link kept the old inode is unverified").toBe(false);
      expect(round.reason, "with the machine reason hardlinked_store_file").toBe("hardlinked_store_file");
    }
  }, 120_000);
});
