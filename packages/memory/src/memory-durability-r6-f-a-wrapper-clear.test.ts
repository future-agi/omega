/**
 * R6 durability line, F-A (ruling I3): the clear of damaged sidecars is deployment-operator only, and its one audit entry carries an actor kind of the enum
 * (operator, service). A forwarding wrapper (`createExplainableMemoryStore(createProvenanceStampingMemoryStore(raw))`) forwards every property of the raw store
 * bound to it, so a clear capability reachable as a property would reach the raw store through the wrapper. Asserted here: the wrapper chain cannot clear (refused,
 * entries remain, no audit entry), and every reachable way to the capability (the prototype's own symbols, a `Symbol.for` lookup, the wrapper's property) with a
 * free-text actor kind is refused, with nothing of that text in the store document. Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { clearDamagedSidecars, damagedSidecarsPresent } from "./stores/memory-tombstones.js";
import { createExplainableMemoryStore } from "./memory-explain.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_71";
const BO = "Bo keeps the spare key ERASURE_CANARY_72";
const FREE_TEXT = "tenant admin Bo of org-b ERASURE_CANARY_73";
const TAIL = ".tombstones.json.damaged-";
const CLEAR_KEY = "omega.memory.damaged-sidecar-clear";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: { omegaRetentionClass: "operational" } };

/** A clear-text store with one record and two damaged entries beside it. */
async function planted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r6-fa-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const raw = new FileMemoryStore(file, { embedder: null, selector: null, encryption: false } as never);
  await raw.put({ ...base, content: ANA });
  writeFileSync(path.join(dir, `memory.json${TAIL}0123456789abcdef`), `{"tombstones": [{"record": {"content": "${BO}"`);
  writeFileSync(path.join(dir, `memory.json${TAIL}fedcba9876543210`), `{"tombstones": [`);
  return { dir, file, raw };
}
const damagedNames = async (dir: string) => (await readdir(dir)).filter((name) => name.includes(TAIL)).sort();
const clearedEntries = (file: string) => ((JSON.parse(readFileSync(file, "utf8")) as { operations: { metadata?: Record<string, unknown> }[] }).operations).filter((operation) => operation.metadata?.op === "damaged_sidecar_cleared");

/** Every function-valued property, on the object and its prototype chain, whose key names a clear of damaged entries. */
function clearCandidates(object: object): { label: string; fn: (...args: unknown[]) => unknown }[] {
  const found: { label: string; fn: (...args: unknown[]) => unknown }[] = [];
  for (let at: object | null = object; at !== null && at !== Object.prototype; at = Object.getPrototypeOf(at) as object | null) {
    for (const key of [...Object.getOwnPropertySymbols(at), ...Object.getOwnPropertyNames(at)]) {
      const name = typeof key === "symbol" ? key.description ?? "" : key;
      if (!/clear/i.test(name) || !/damaged|quarantine/i.test(name)) continue;
      const value = (at as Record<PropertyKey, unknown>)[key];
      if (typeof value === "function") found.push({ label: `own key ${name}`, fn: (value as (...args: unknown[]) => unknown).bind(object) });
    }
  }
  return found;
}

/** Call a capability and report whether it went through (true) or was refused (false). */
async function wentThrough(call: () => unknown): Promise<boolean> {
  try { await call(); return true; } catch { return false; }
}

describe("R6 F-A: a forwarding wrapper chain cannot clear damaged entries", () => {
  it("clearDamagedSidecars refuses the wrapper chain: the entries remain and no audit entry is written", async () => {
    const at = await planted();
    const wrapped = createExplainableMemoryStore(createProvenanceStampingMemoryStore(at.raw));
    await expect(clearDamagedSidecars(wrapped, { actorKind: "operator" }), "the wrapper chain is refused").rejects.toBeInstanceOf(Error);
    expect(await damagedNames(at.dir), "a refused clear removes nothing").toHaveLength(2);
    expect(clearedEntries(at.file), "a refused clear writes no audit entry").toEqual([]);
  });

  it("the wrapper chain's Symbol.for clear property does not clear: the entries remain and no audit entry is written", async () => {
    const at = await planted();
    const wrapped = createExplainableMemoryStore(createProvenanceStampingMemoryStore(at.raw)) as unknown as Record<symbol, unknown>;
    const forwarded = wrapped[Symbol.for(CLEAR_KEY)];
    const through = typeof forwarded === "function" && await wentThrough(() => (forwarded as (options: object) => unknown)({ actorKind: "operator" }));
    expect(through, "the wrapper does not forward a clear capability").toBe(false);
    expect(await damagedNames(at.dir), "the wrapper removed nothing").toHaveLength(2);
    expect(clearedEntries(at.file), "the wrapper wrote no audit entry").toEqual([]);
  });

  it("every reachable capability with a free-text actor kind is refused, and that text lands nowhere in the store document", async () => {
    const at = await planted();
    const wrapped = createExplainableMemoryStore(createProvenanceStampingMemoryStore(at.raw));
    const paths: { label: string; call: () => unknown }[] = [
      { label: "clearDamagedSidecars on the raw store", call: () => clearDamagedSidecars(at.raw, { actorKind: FREE_TEXT as never }) },
      { label: "clearDamagedSidecars on the wrapper chain", call: () => clearDamagedSidecars(wrapped, { actorKind: FREE_TEXT as never }) }
    ];
    for (const target of [at.raw, wrapped]) {
      for (const candidate of clearCandidates(target)) paths.push({ label: candidate.label, call: () => candidate.fn({ actorKind: FREE_TEXT }) });
      const byKey = (target as unknown as Record<symbol, unknown>)[Symbol.for(CLEAR_KEY)];
      if (typeof byKey === "function") {
        paths.push({ label: "Symbol.for lookup, called on the store", call: () => (byKey as (options: object) => unknown).call(target, { actorKind: FREE_TEXT }) });
        paths.push({ label: "Symbol.for lookup, called on the raw store", call: () => (byKey as (options: object) => unknown).call(at.raw, { actorKind: FREE_TEXT }) });
      }
    }
    const proto = Object.getPrototypeOf(at.raw) as Record<symbol, unknown>;
    for (const symbol of Object.getOwnPropertySymbols(proto)) {
      if (symbol.description !== CLEAR_KEY || typeof proto[symbol] !== "function") continue;
      paths.push({ label: "the prototype's own symbol", call: () => (proto[symbol] as (options: object) => unknown).call(at.raw, { actorKind: FREE_TEXT }) });
    }
    const through = [];
    for (const each of paths) if (await wentThrough(each.call)) through.push(each.label);
    expect(through, "no path takes a free-text actor kind").toEqual([]);
    expect(readFileSync(at.file, "utf8"), "the free-text actor kind is nowhere in the store document").not.toContain("ERASURE_CANARY_73");
    expect(clearedEntries(at.file), "no audit entry was written").toEqual([]);
    expect(await damagedNames(at.dir), "nothing was removed").toHaveLength(2);
  });

  it("an actor kind read as operator once and as free text afterwards does not land in the audit entry", async () => {
    const at = await planted();
    let reads = 0;
    const options = { get actorKind() { reads += 1; return reads === 1 ? "operator" : FREE_TEXT; } };
    await clearDamagedSidecars(at.raw, options as never).catch(() => undefined); // a refusal is fine; the document is the assertion
    expect(readFileSync(at.file, "utf8"), "the free-text actor kind is nowhere in the store document").not.toContain("ERASURE_CANARY_73");
    for (const entry of clearedEntries(at.file)) expect(["operator", "service"], "a recorded actor kind is of the enum").toContain(entry.metadata?.actorKind);
  });

  it("the raw store still clears, records an enum actor kind, and damagedSidecarsPresent still reads the raw store (and answers false for the wrapper)", async () => {
    const at = await planted();
    const wrapped = createExplainableMemoryStore(createProvenanceStampingMemoryStore(at.raw));
    expect(await damagedSidecarsPresent(at.raw), "the raw store reports its damaged entries").toBe(true);
    expect(await damagedSidecarsPresent(wrapped), "a wrapper answers false").toBe(false);
    expect(await clearDamagedSidecars(at.raw, { actorKind: "operator" })).toEqual({ count: 2, cleared: 2 });
    expect(clearedEntries(at.file).map((entry) => entry.metadata)).toEqual([{ op: "damaged_sidecar_cleared", count: 2, actorKind: "operator" }]);
    expect(await damagedSidecarsPresent(at.raw)).toBe(false);
  });

  it("a subclass of the file store still clears through clearDamagedSidecars", async () => {
    const at = await planted();
    class Sub extends FileMemoryStore {}
    const sub = new Sub(at.file, { embedder: null, selector: null, encryption: false } as never);
    expect(await damagedSidecarsPresent(sub)).toBe(true);
    expect(await clearDamagedSidecars(sub, { actorKind: "service" })).toEqual({ count: 2, cleared: 2 });
    expect(clearedEntries(at.file).map((entry) => entry.metadata)).toEqual([{ op: "damaged_sidecar_cleared", count: 2, actorKind: "service" }]);
  });
});
