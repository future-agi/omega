/**
 * Invariant: a parked id is not live at the same time (fi-security ruling, parked restore, item (c)).
 *
 * A seeded, deterministic generator drives a sealed `FileMemoryStore` through random sequences of put, tombstone, restore(id),
 * erase, consolidation apply (replay, prune and insert steps), consolidation rollback, snapshot restore and portable import.
 * After every step:
 * - no id is both live and parked;
 * - no erased id is live or parked;
 * - the sealed sidecar holds no plaintext of any record (no record text, no record id, no canary);
 * - a refused restore, import, rollback, unpark or consolidation apply wrote nothing (the document and sidecar bytes are unchanged).
 * PI-2 (security lens F2-F4) walks the same seed through put, tombstone, restore(id), erase and purge with injected failures: a
 * tombstone whose document publish fails, a tombstone whose rollback fails too, a restore whose second step fails, and a sidecar temp a
 * crash left. After every step a fresh store object opens the file (a locked open), and then: no id is both live and parked, no erased
 * id is live or parked, no record is lost, and no ERASURE_CANARY is in the sidecar or any temp file.
 * Synthetic fixtures (Ana, Bo, Cy); canary ERASURE_CANARY.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// PI-2's injected failures; every counter is 0 outside a PI-2 step, so PI-1 runs on the real calls.
const inject = vi.hoisted(() => ({ documentRename: 0, sidecarRename: 0, sidecarPasses: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (inject.sidecarRename > 0 && to.endsWith(".tombstones.json")) {
        if (inject.sidecarPasses > 0) { inject.sidecarPasses -= 1; return actual.renameSync(from, to); }
        inject.sidecarRename -= 1;
        throw Object.assign(new Error("injected EIO on the sidecar rename"), { code: "EIO" });
      }
      return actual.renameSync(from, to);
    }
  };
});

const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
const { FileMemoryStore, applyFileMemoryConsolidationBatch, isSealedMemoryFile, rollbackFileMemoryConsolidationBatch } = await import("./stores/memory.js");
import type { MemoryConsolidationPlan, MemoryRecord, MemorySnapshotBundle } from "./stores/memory.js";

const ERASURE_CANARY = "Cy hides the boathouse key in the red tin";
// A secret-like value the default write gate refuses, written through a gate-off object on the same file, so a rollback of a batch that
// touched it needs the before-image exemption and runs the ledger's stale check. Split so that no scanner reads it as a real key.
const GATED_TEXT = "deploy with " + "AKIA" + "ABCDEFGHIJKLMNOP";
const SEED = 0x13211;
const SEQUENCES = 200;
const STEPS = 12;
const NAMES = ["Ana", "Bo", "Cy"] as const;
const FIXED_TIME = "2030-01-01T00:00:00.000Z";

/** mulberry32: a small seeded generator, so every run walks the same sequences. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op = "put" | "tombstone" | "unpark" | "erase" | "apply" | "rollback" | "snapshot" | "restoreSnapshot" | "import";
const OPS: readonly Op[] = ["put", "put", "tombstone", "tombstone", "unpark", "erase", "apply", "rollback", "snapshot", "restoreSnapshot", "restoreSnapshot", "import"];
/** The operations whose refusal must leave every byte where it was. */
const REFUSABLE: ReadonlySet<Op> = new Set(["unpark", "apply", "rollback", "restoreSnapshot", "import"]);

function action(id: string, kind: string, mutation: object) {
  return {
    id, kind, phase: "mutate", priority: "high", label: id, detail: "",
    dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [], proposedMutation: mutation
  };
}

/** The refusal kind of an error a restore path threw, or undefined for an error that is not a known refusal. */
function refusalKind(error: unknown): string | undefined {
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (code === "parked_conflict") return "parked_conflict";
  if (code === "MEM_TOMBSTONE_ERASED") return "erased";
  if (code === "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED") return String((error as { reason?: unknown }).reason);
  if (code === "MEMORY_WRITE_BLOCKED") return "write_gate";
  if (error instanceof Error && error.name === "MemoryConsolidationStaleError") return "stale_plan";
  if (error instanceof Error && /record id\(s\) were erased from this store/.test(error.message)) return "erased";
  return undefined;
}

async function runSequence(index: number, random: () => number, kinds: Map<string, number>): Promise<{ readonly steps: number; readonly refused: number }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-parked-invariant-"));
  const file = path.join(dir, "memory.json");
  const sidecar = `${file}.tombstones.json`;
  const store = new FileMemoryStore(file, { embedder: null });
  const gateOff = new FileMemoryStore(file, { embedder: null, writeGate: false }); // another writer on the same file
  const pick = <T>(items: readonly T[]): T | undefined => (items.length === 0 ? undefined : items[Math.floor(random() * items.length)]);
  const known = new Map<string, MemoryRecord>(); // every record version this sequence has seen, by id: the last copy
  const texts = new Set<string>([ERASURE_CANARY]);
  const bundles: MemorySnapshotBundle[] = [];
  const receipts: Awaited<ReturnType<typeof applyFileMemoryConsolidationBatch>>[] = [];
  const read = (target: string) => (existsSync(target) ? readFileSync(target, "utf8") : undefined);
  let refused = 0, made = 0;
  try {
    for (let step = 0; step < STEPS; step++) {
      const live = await store.list();
      for (const record of live) known.set(record.id, record);
      const liveIds = live.map((record) => record.id);
      const parkedIds = [...memoryParkedIds(store)];
      const op = pick(OPS)!;
      const before = { document: read(file), sidecar: read(sidecar) };
      const where = `sequence ${index}, step ${step}, ${op}`;
      try {
        switch (op) {
          case "put": {
            const name = pick(NAMES)!;
            const gated = random() < 0.3;
            const content = `${name}: ${gated ? GATED_TEXT : ERASURE_CANARY} #${index}.${made++}`;
            texts.add(content);
            const record = await (gated ? gateOff : store).put({ content, scope: "workspace", workspaceId: "w", agentId: name.toLowerCase(), kind: "working", tags: [], importance: 0.5 });
            known.set(record.id, record);
            break;
          }
          case "tombstone": {
            const id = pick(liveIds);
            if (id !== undefined) await store.tombstone(id, { reason: "decay-eviction" });
            break;
          }
          case "unpark": {
            const id = pick(parkedIds);
            if (id !== undefined) await store.restore(id);
            break;
          }
          case "erase": {
            const id = pick([...known.keys()]);
            if (id !== undefined) await store.delete(id, { redactContent: true });
            break;
          }
          case "apply": {
            const replay = liveIds.filter(() => random() < 0.5);
            const prune = replay.filter(() => random() < 0.5);
            const insert = pick([...known.keys()].filter((id) => !liveIds.includes(id)));
            const actions = [
              ...replay.map((id, n) => action(`act_replay_${n}`, "replay_episode", { kind: "replay_record", recordId: id, outputArtifactKinds: ["summary"] })),
              ...prune.map((id, n) => action(`act_prune_${n}`, "prune_memory", { kind: "prune_record", recordId: id, reason: "expired", preserveTombstone: false })),
              ...(insert === undefined ? [] : [action("act_add", "add_memory", { kind: "add_record", record: known.get(insert)! })])
            ];
            if (actions.length === 0) break;
            const plan = {
              id: `plan_${index}_${step}`, fingerprint: `fp_${index}_${step}`, generatedAt: FIXED_TIME, sourceBundleId: "bundle_inv", sourceSnapshotId: "snapshot_inv",
              status: "ready", summary: {}, gates: [], rollback: {}, actions
            } as unknown as MemoryConsolidationPlan;
            receipts.push(await applyFileMemoryConsolidationBatch(store, plan, [
              ...replay.map((id, n) => ({ actionId: `act_replay_${n}`, kind: "replay_record" as const, recordId: id, transform: (current: MemoryRecord) => ({ ...current, tags: [...current.tags, `replayed${step}`] }) })),
              ...prune.map((id, n) => ({ actionId: `act_prune_${n}`, kind: "prune_record" as const, recordId: id })),
              ...(insert === undefined ? [] : [{ actionId: "act_add", kind: "add_record" as const, record: known.get(insert)! }])
            ]));
            break;
          }
          case "rollback": {
            const receipt = pick(receipts);
            if (receipt !== undefined) await rollbackFileMemoryConsolidationBatch(store, receipt);
            break;
          }
          case "snapshot":
            bundles.push(await store.exportSnapshot());
            break;
          case "restoreSnapshot": {
            const bundle = pick(bundles);
            if (bundle !== undefined) await store.restoreSnapshot(bundle, random() < 0.2 ? { allowErased: true } : {});
            break;
          }
          case "import": {
            const id = pick([...known.keys()].filter((held) => !liveIds.includes(held)));
            if (id !== undefined) await store.importPortableState({ records: [known.get(id)!], blocks: [], links: [], operations: [] }, random() < 0.2 ? { allowErased: true } : {});
            break;
          }
        }
      } catch (error) {
        const kind = refusalKind(error);
        expect(kind, `${where}: a known refusal, not a defect (${String(error)})`).toBeDefined();
        kinds.set(`${op}:${kind}`, (kinds.get(`${op}:${kind}`) ?? 0) + 1);
        expect(REFUSABLE.has(op), `${where}: only a restore path refuses (${String(error)})`).toBe(true);
        expect({ document: read(file), sidecar: read(sidecar) }, `${where}: a refused operation wrote nothing`).toEqual(before);
        refused += 1;
      }
      // The invariant, after every step.
      const liveAfter = new Set((await store.list()).map((record) => record.id));
      const parkedAfter = memoryParkedIds(store);
      const erased = new Set(await store.erasedIds());
      for (const id of parkedAfter) expect(liveAfter.has(id), `${where}: ${id} is live and parked`).toBe(false);
      for (const id of erased) {
        expect(liveAfter.has(id), `${where}: erased ${id} is live`).toBe(false);
        expect(parkedAfter.has(id), `${where}: erased ${id} is parked`).toBe(false);
      }
      const raw = read(sidecar);
      if (raw !== undefined) {
        expect(isSealedMemoryFile(raw), `${where}: the sidecar is sealed`).toBe(true);
        for (const text of texts) expect(raw.includes(text), `${where}: the sidecar holds record text`).toBe(false);
        for (const id of known.keys()) expect(raw.includes(id), `${where}: the sidecar holds a record id`).toBe(false);
      }
    }
    return { steps: STEPS, refused };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a parked id is not live at the same time, over random sequences", () => {
  it(`PI-1: ${SEQUENCES} seeded sequences of put, tombstone, restore(id), erase, consolidation apply, rollback, restoreSnapshot and import keep the invariant (seed 0x${SEED.toString(16)})`, async () => {
    const random = generator(SEED);
    const kinds = new Map<string, number>();
    let steps = 0, refused = 0;
    for (let index = 0; index < SEQUENCES; index++) {
      const result = await runSequence(index, random, kinds);
      steps += result.steps;
      refused += result.refused;
    }
    expect(steps).toBe(SEQUENCES * STEPS);
    expect(refused, "the walk reached refusals, so the zero-write check ran").toBeGreaterThan(0);
    console.log(`parked invariant: seed 0x${SEED.toString(16)}, ${SEQUENCES} sequences, ${steps} steps, refusals ${JSON.stringify(Object.fromEntries([...kinds].sort()))}`);
    // Each refusal family the ruling names is reached by the seeded walk, so the zero-write check ran for each of them.
    for (const kind of ["restoreSnapshot:parked_conflict", "import:parked_conflict", "apply:parked_conflict", "rollback:changed_after_batch"]) {
      expect(kinds.get(kind) ?? 0, `the walk reached ${kind}`).toBeGreaterThan(0);
    }
  }, 600_000);
});

type FailureOp = "put" | "tombstone" | "tombstone-publish-fails" | "tombstone-rollback-fails" | "unpark" | "unpark-step2-fails" | "erase" | "crash-temp" | "purge";
const FAILURE_OPS: readonly FailureOp[] = ["put", "put", "put", "tombstone", "tombstone", "tombstone-publish-fails", "tombstone-rollback-fails", "unpark", "unpark-step2-fails", "unpark-step2-fails", "erase", "crash-temp", "purge"];
const FAILURE_SEQUENCES = 80;
const FAILURE_STEPS = 14;

/** The failure kind of an error a PI-2 step threw, or undefined for an error that is not an expected outcome. */
function failureKind(error: unknown): string | undefined {
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (code === "MEM_TOMBSTONE_RESTORE_PARTIAL") return "restore_partial";
  if (code === "MEM_TOMBSTONE_ERASED") return "erased";
  if (error instanceof Error && /^injected EIO/.test(error.message)) return "injected";
  return undefined;
}

async function runFailureSequence(index: number, random: () => number, kinds: Map<string, number>): Promise<number> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-parked-invariant-failures-"));
  const file = path.join(dir, "memory.json");
  const sidecar = `${file}.tombstones.json`;
  const store = new FileMemoryStore(file, { embedder: null });
  const pick = <T>(items: readonly T[]): T | undefined => (items.length === 0 ? undefined : items[Math.floor(random() * items.length)]);
  const texts = new Set<string>([ERASURE_CANARY]);
  const held = new Set<string>(); // every id put and not erased: it is live or parked after every step (no loss)
  const ids = new Set<string>();
  let made = 0, failed = 0;
  try {
    for (let step = 0; step < FAILURE_STEPS; step++) {
      const liveIds = (await store.list()).map((record) => record.id);
      const parkedIds = [...memoryParkedIds(store)];
      const op = pick(FAILURE_OPS)!;
      const where = `failure sequence ${index}, step ${step}, ${op}`;
      try {
        switch (op) {
          case "put": {
            const name = pick(NAMES)!;
            const content = `${name}: ${ERASURE_CANARY} #${index}.${made++}`;
            texts.add(content);
            const record = await store.put({ content, scope: "workspace", workspaceId: "w", agentId: name.toLowerCase(), kind: "working", tags: [`tag-${content}`], importance: 0.5 });
            held.add(record.id); ids.add(record.id);
            break;
          }
          case "tombstone":
          case "tombstone-publish-fails":
          case "tombstone-rollback-fails": {
            const id = pick(liveIds);
            if (id === undefined) break;
            if (op !== "tombstone") inject.documentRename = 1;
            if (op === "tombstone-rollback-fails") { inject.sidecarPasses = 1; inject.sidecarRename = 1; }
            try {
              await store.tombstone(id, { reason: "decay-eviction" });
            } finally {
              // Count a failed tombstone whose rollback failed too: the id is live and parked before the open below.
              if (memoryParkedIds(store).has(id) && (await store.get(id)) !== undefined) kinds.set(`${op}:left-live-and-parked`, (kinds.get(`${op}:left-live-and-parked`) ?? 0) + 1);
            }
            break;
          }
          case "unpark":
          case "unpark-step2-fails": {
            const id = pick(parkedIds);
            if (id === undefined) break;
            if (op === "unpark-step2-fails") inject.sidecarRename = 1;
            await store.restore(id);
            break;
          }
          case "erase": {
            const id = pick([...ids]);
            if (id === undefined) break;
            await store.delete(id, { redactContent: true });
            held.delete(id);
            break;
          }
          case "crash-temp": // the clear-text temp a crash leaves between a sidecar temp write and its rename
            writeFileSync(`${sidecar}.${(index * 1000 + step).toString(16).padStart(16, "0")}`, `${ERASURE_CANARY} ${[...texts].join(" ")}\n`, { mode: 0o600 });
            break;
          case "purge":
            await store.purgeTombstones({ all: true });
            for (const id of parkedIds) held.delete(id);
            break;
        }
      } catch (error) {
        const kind = failureKind(error);
        expect(kind, `${where}: an expected outcome, not a defect (${String(error)})`).toBeDefined();
        kinds.set(`${op}:${kind}`, (kinds.get(`${op}:${kind}`) ?? 0) + 1);
        failed += 1;
      } finally {
        inject.documentRename = 0; inject.sidecarRename = 0; inject.sidecarPasses = 0;
      }
      // A fresh store object opens the file (the locked open), then the invariant holds on what it reads.
      const opened = new FileMemoryStore(file, { embedder: null });
      await opened.listTombstones();
      const liveAfter = new Set((await opened.list()).map((record) => record.id));
      const parkedAfter = memoryParkedIds(opened);
      const erased = new Set(await opened.erasedIds());
      for (const id of parkedAfter) expect(liveAfter.has(id), `${where}: ${id} is live and parked after the open`).toBe(false);
      for (const id of erased) {
        expect(liveAfter.has(id), `${where}: erased ${id} is live`).toBe(false);
        expect(parkedAfter.has(id), `${where}: erased ${id} is parked`).toBe(false);
      }
      for (const id of held) expect(liveAfter.has(id) || parkedAfter.has(id), `${where}: ${id} was lost`).toBe(true);
      const raw = existsSync(sidecar) ? readFileSync(sidecar, "utf8") : undefined;
      if (raw !== undefined) {
        expect(isSealedMemoryFile(raw), `${where}: the sidecar is sealed`).toBe(true);
        for (const text of texts) expect(raw.includes(text), `${where}: the sidecar holds record text`).toBe(false);
      }
      const temps = readdirSync(dir).filter((name) => name.startsWith(`${path.basename(sidecar)}.`) || name.endsWith(".tmp"));
      expect(temps, `${where}: no temp file stays after the open`).toEqual([]);
    }
    return failed;
  } finally {
    inject.documentRename = 0; inject.sidecarRename = 0; inject.sidecarPasses = 0;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a parked id is not live at the same time, over random sequences with injected failures", () => {
  it(`PI-2: ${FAILURE_SEQUENCES} seeded sequences with failed tombstone publishes, failed rollbacks, failed restore steps and crash temps keep the invariant after a fresh open (seed 0x${SEED.toString(16)})`, async () => {
    const random = generator(SEED);
    const kinds = new Map<string, number>();
    let failed = 0;
    for (let index = 0; index < FAILURE_SEQUENCES; index++) failed += await runFailureSequence(index, random, kinds);
    console.log(`parked invariant with failures: seed 0x${SEED.toString(16)}, ${FAILURE_SEQUENCES} sequences, ${FAILURE_SEQUENCES * FAILURE_STEPS} steps, outcomes ${JSON.stringify(Object.fromEntries([...kinds].sort()))}`);
    expect(failed, "the walk reached injected failures").toBeGreaterThan(0);
    for (const kind of ["tombstone-publish-fails:injected", "tombstone-rollback-fails:injected", "tombstone-rollback-fails:left-live-and-parked", "unpark-step2-fails:restore_partial"]) {
      expect(kinds.get(kind) ?? 0, `the walk reached ${kind}`).toBeGreaterThan(0);
    }
  }, 600_000);
});
