// Specialist admission, adversarially: malformed records from untyped callers, every way a duty check
// can fail, cancellation at each await, re-admission, and retirement rules.
import { describe, expect, it } from "vitest";
import {
  admitSpecialist,
  retireSpecialist,
  InMemorySpecialistRegistry,
  type SpecialistRecord
} from "./specialist-admission.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";

const NOW = "2026-07-02T00:00:00.000Z";
const ok: ExecuteResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
const record = (over: Partial<SpecialistRecord> = {}): SpecialistRecord => ({
  id: "spec-1", role: "triage", duty: "classify", spawnedByAgentId: "lead", memoryView: "scope:x", toolGrants: ["read"],
  proofChecks: [{ id: "c1", command: "node a.js" }], ...over
});
const deps = (execute: ExecutePort = async () => ok, registry = new InMemorySpecialistRegistry()) => ({ ledger: createPromotionLedger(() => NOW), execute, registry, nowIso: () => NOW });

describe("malformed records are refused, never thrown on", () => {
  it("missing or blank id, role or duty refuses before any check runs", async () => {
    let ran = 0;
    const d = deps(async () => { ran += 1; return ok; });
    for (const over of [{ id: "" }, { id: "   " }, { role: " " }, { duty: "" }, { id: undefined }, { role: undefined }, { duty: undefined }]) {
      const r = await admitSpecialist(record(over as never), d);
      expect(r.admitted, JSON.stringify(over)).toBe(false);
      expect(r.reason).toMatch(/missing id \/ role \/ duty/);
    }
    expect(ran).toBe(0);
    expect(d.registry.list()).toEqual([]);
  });

  it("an untyped caller that omits spawnedByAgentId, toolGrants or memoryView gets a refusal, not a TypeError", async () => {
    for (const over of [{ spawnedByAgentId: undefined }, { toolGrants: undefined }, { memoryView: undefined }]) {
      const d = deps();
      const r = await admitSpecialist(record(over as never), d);
      expect(r.admitted, JSON.stringify(over)).toBe(false);
      expect(d.registry.list()).toEqual([]);
    }
  });

  it("an id padded with spaces is stored and retired under its trimmed id", async () => {
    const d = deps();
    const r = await admitSpecialist(record({ id: "  spec-pad  " }), d);
    expect(r.admitted).toBe(true);
    expect(d.registry.get("spec-pad")).toBeDefined();
    expect((await retireSpecialist("spec-pad", { reason: "r", actor: "me" }, d)).retired).toBe(true);
  });
});

describe("duty checks", () => {
  it("all must pass: one failing check among many refuses, runs them in order, and reports each result", async () => {
    const order: string[] = [];
    const d = deps(async (cmd) => { order.push(cmd); return { ...ok, exitCode: cmd.includes("bad") ? 3 : 0 }; });
    const r = await admitSpecialist(record({ proofChecks: [{ id: "a", command: "ok1" }, { id: "b", command: "bad" }, { id: "c", command: "ok2" }] }), d);
    expect(r.admitted).toBe(false);
    expect(order).toEqual(["ok1", "bad", "ok2"]);
    expect(r.checkResults!.map((c) => [c.id, c.passed, c.exitCode])).toEqual([["a", true, 0], ["b", false, 3], ["c", true, 0]]);
    expect(d.registry.list()).toEqual([]);
  });

  it("a timed-out check fails even with exit code 0; a check that throws fails closed with the error in its evidence", async () => {
    const timedOut = await admitSpecialist(record(), deps(async () => ({ ...ok, timedOut: true })));
    expect(timedOut.admitted).toBe(false);
    expect(timedOut.checkResults![0]!.evidence).toContain("timed out");
    const threw = await admitSpecialist(record(), deps(async () => { throw new Error("sandbox gone"); }));
    expect(threw.admitted).toBe(false);
    expect(threw.checkResults![0]).toMatchObject({ passed: false, exitCode: -1 });
    expect(threw.checkResults![0]!.evidence).toContain("sandbox gone");
  });

  it("an exit code that is not exactly 0 never passes: negative, NaN, undefined, and a string '0'", async () => {
    for (const exitCode of [-1, 1, 255, Number.NaN, undefined, "0"]) {
      const r = await admitSpecialist(record(), deps(async () => ({ ...ok, exitCode: exitCode as never })));
      expect(r.admitted, String(exitCode)).toBe(false);
    }
  });

  it("an execute port that returns nothing is a failed check, not a crash", async () => {
    const r = await admitSpecialist(record(), deps((async () => undefined) as never));
    expect(r.admitted).toBe(false);
  });

  it("each check's timeout is passed to the port, and a check with none passes no options", async () => {
    const seen: unknown[] = [];
    await admitSpecialist(record({ proofChecks: [{ id: "a", command: "x", timeoutMs: 1234 }, { id: "b", command: "y" }] }), deps(async (_c, o) => { seen.push(o); return ok; }));
    expect(seen).toEqual([{ timeoutMs: 1234 }, undefined]);
  });

  it("no proof checks at all is a refusal with the no-proof reason, and nothing is persisted", async () => {
    const d = deps();
    const r = await admitSpecialist(record({ proofChecks: [] }), d);
    expect(r.admitted).toBe(false);
    expect(r.checkResults![0]!.id).toBe("no-duty-proof");
    expect(d.registry.list()).toEqual([]);
  });
});

describe("cancellation", () => {
  it("an already-aborted signal stops admission before anything runs", async () => {
    let ran = 0;
    const ac = new AbortController();
    ac.abort();
    const d = { ...deps(async () => { ran += 1; return ok; }), signal: ac.signal };
    await expect(admitSpecialist(record(), d)).rejects.toThrow();
    expect(ran).toBe(0);
    expect(d.registry.list()).toEqual([]);
  });

  it("an abort while a check runs rejects, persists nothing, and runs no later check", async () => {
    const ac = new AbortController();
    const started: string[] = [];
    const d = { ...deps(async (cmd) => { started.push(cmd); if (cmd === "first") ac.abort(); await new Promise((r) => setTimeout(r, 20)); return ok; }), signal: ac.signal };
    await expect(admitSpecialist(record({ proofChecks: [{ id: "1", command: "first" }, { id: "2", command: "second" }] }), d)).rejects.toThrow();
    expect(started).toEqual(["first"]);
    expect(d.registry.list()).toEqual([]);
  });

  it("an abort after the last check but before persistence leaves the registry empty", async () => {
    const ac = new AbortController();
    const d = { ...deps(async () => { queueMicrotask(() => ac.abort()); return ok; }), signal: ac.signal };
    await admitSpecialist(record(), d).catch(() => undefined);
    expect(d.registry.list()).toEqual([]);
  });
});

describe("re-admission and retirement", () => {
  it("admitting the same id again replaces the entry with a NEW decision id and the new record's grants", async () => {
    const d = deps();
    const first = await admitSpecialist(record(), d);
    const second = await admitSpecialist(record({ toolGrants: ["read", "write"] }), d);
    expect(second.decision!.id).not.toBe(first.decision!.id);
    const stored = d.registry.get("spec-1")!;
    expect(stored.admissionDecisionId).toBe(second.decision!.id);
    expect(stored.record.toolGrants).toEqual(["read", "write"]);
    expect(d.registry.list()).toHaveLength(1);
  });

  it("a failed re-admission leaves the previously admitted specialist exactly as it was", async () => {
    const d = deps();
    const first = await admitSpecialist(record(), d);
    const before = JSON.stringify(d.registry.get("spec-1"));
    const bad = await admitSpecialist(record({ toolGrants: ["everything"] }), { ...d, execute: async () => ({ ...ok, exitCode: 1 }) });
    expect(bad.admitted).toBe(false);
    expect(JSON.stringify(d.registry.get("spec-1"))).toBe(before);
    expect(d.registry.get("spec-1")!.admissionDecisionId).toBe(first.decision!.id);
  });

  it("retire marks the entry retired, leaves the admitted record untouched, and a second retire is refused", async () => {
    const d = deps();
    const a = await admitSpecialist(record(), d);
    const r = await retireSpecialist("spec-1", { reason: "obsolete", actor: "ops" }, d);
    expect(r).toMatchObject({ retired: true });
    const entry = d.registry.get("spec-1")!;
    expect(entry.retirement).toMatchObject({ reason: "obsolete", actor: "ops", supersedingDecisionId: r.decision!.id });
    expect(entry.record).toEqual(record());
    expect(entry.admissionDecisionId).toBe(a.decision!.id);
    expect((await retireSpecialist("spec-1", { reason: "again", actor: "ops" }, d)).reason).toMatch(/already retired/);
  });

  it("retiring an id that was never admitted is refused and writes no decision", async () => {
    const d = deps();
    const r = await retireSpecialist("ghost", { reason: "x", actor: "ops" }, d);
    expect(r).toMatchObject({ retired: false });
    expect(r.decision).toBeUndefined();
  });

  it("a re-admission after retirement starts a fresh, un-retired entry", async () => {
    const d = deps();
    await admitSpecialist(record(), d);
    await retireSpecialist("spec-1", { reason: "x", actor: "ops" }, d);
    await admitSpecialist(record(), d);
    expect(d.registry.get("spec-1")!.retirement).toBeUndefined();
    expect((await retireSpecialist("spec-1", { reason: "again", actor: "ops" }, d)).retired).toBe(true);
  });

  it("many specialists admitted in parallel each get their own entry and decision", async () => {
    const d = deps();
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => admitSpecialist(record({ id: `s${i}` }), d)));
    expect(results.every((r) => r.admitted)).toBe(true);
    expect(new Set(results.map((r) => r.decision!.id)).size).toBe(12);
    expect(d.registry.list()).toHaveLength(12);
  });
});
