/**
 * R4 durability line, A1 (fuzz): no tenant-controlled bytes, fed through the normal write path (put, update, tombstone, restore, erase, reopen,
 * concurrent puts, tenant views), produce a damaged entry (`<sidecar>.damaged-<16 hex>`) or an unparseable clear sidecar. A refusal of a hostile
 * value with a clear Error is an allowed outcome; silent damage is not. These tests guard B: they are expected to pass at B and to keep passing
 * after the fix. A test titled "A1 FINDING:" would mark a scenario that produced a damaged entry.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import * as tombstoneModule from "./stores/memory-tombstones.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const tenantA = { orgId: "org-a", workspaceId: "w" };
const tenantB = { orgId: "org-b", workspaceId: "w" };
const SLOW = 120_000;

type Kind = "clear" | "sealed";
const KINDS: Kind[] = ["clear", "sealed"];

async function fresh(kind: Kind) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r4-a1-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const options = kind === "clear" ? { embedder: null, encryption: false } : { embedder: null };
  return { dir, file, kind, open: () => new FileMemoryStore(file, options as never) };
}
type Fixture = Awaited<ReturnType<typeof fresh>>;

/** The hostile strings of the spec, each with a label that names it in an assertion message. */
const HOSTILE_STRINGS: Array<[label: string, text: string]> = [
  ["lone high surrogate", "Ana ERASURE_CANARY_1 \ud800 tail"],
  ["lone low surrogate", "Ana ERASURE_CANARY_2 \udc00 tail"],
  ["invalid utf-8 read as latin1", `Ana ERASURE_CANARY_3 ${Buffer.from([0xff, 0xfe, 0xc0, 0x80]).toString("latin1")}`],
  ["NUL bytes", "Ana ERASURE_CANARY_4 \u0000\u0000 tail"],
  ["line and paragraph separators", "Ana ERASURE_CANARY_5   and   tail"],
  ["quotes and backslashes", 'Ana ERASURE_CANARY_6 "quoted" \\ back \\" \\\\ \\u0041 \'single\''],
  ["emoji", "Ana ERASURE_CANARY_7 \u{1f600}\u{1f9d1}‍\u{1f33e} done"],
  ["byte order mark", "﻿Ana ERASURE_CANARY_8 ﻿"],
  ["damaged name literal", "Ana ERASURE_CANARY_9 .damaged-0123456789abcdef memory.json.tombstones.json.damaged-0123456789abcdef"],
  ["script close tag", "Ana ERASURE_CANARY_10 </script><script>alert(1)</script>"],
  ["json object fragment", 'Ana ERASURE_CANARY_11 {"tombstones": [{"record": {"id": "mem_x", "content": "cut here'],
  ["truncated sidecar text", '{"version":1,"tombstones":[{"record":{"id":"mem_fake","content":"ERASURE_CANARY_12'],
  ["json array and escapes", 'Ana ["a", {"b": "\\ud800"}] \\n \\r \\t \\u0000 ERASURE_CANARY_13'],
  ["control characters", "Ana ERASURE_CANARY_14 \u0001\u0002\u0007\u001b[31m\u007f tail"],
];

/** Metadata whose keys are own data properties, built with JSON.parse so `__proto__` is an own key. */
const protoMetadata = () => JSON.parse('{"omegaRetentionClass":"operational","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"x":1}},"toString":"t","valueOf":"v","hasOwnProperty":"h"}');
const nestedMetadata = (depth: number) => {
  const root: Record<string, unknown> = { omegaRetentionClass: "operational" };
  let cursor = root;
  for (let level = 0; level < depth; level++) { const next: Record<string, unknown> = { level, text: `Ana ERASURE_CANARY_20 \ud800 ${level}` }; cursor.child = next; cursor = next; }
  return root;
};

/** The entries of the store dir that carry a damaged name of any spelling (regular or legacy). */
async function damagedEntries(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => /\.damaged-[0-9a-f]{16}$/.test(name) || name.includes(".damaged-")).sort();
}

/** After a stage: zero damaged entries, every clear sidecar parses, `damagedSidecarsPresent` (when the fix exports it) is false. */
async function expectClean(at: Fixture, stage: string): Promise<void> {
  const damaged = await damagedEntries(at.dir);
  expect(damaged, `A1 FINDING: a damaged entry exists in the ${at.kind} store dir after ${stage}`).toEqual([]);
  if (at.kind === "clear") {
    for (const name of (await readdir(at.dir)).filter((entry) => entry.endsWith(".tombstones.json"))) {
      const text = await readFile(path.join(at.dir, name), "utf8");
      let parsed = true;
      try { JSON.parse(text); } catch { parsed = false; }
      expect(parsed, `A1 FINDING: the clear sidecar ${name} does not parse after ${stage}`).toBe(true);
    }
  }
  const present = (tombstoneModule as { damagedSidecarsPresent?: (store: object) => Promise<boolean> }).damagedSidecarsPresent;
  if (typeof present === "function") expect(await present(at.open()), `damagedSidecarsPresent is true after ${stage}`).toBe(false);
}

/** A put that a store may refuse with a clear Error; any other outcome is a stored record. */
async function putOrRefusal(store: FileMemoryStore, record: object): Promise<{ id: string; content: string } | Error> {
  try { return (await store.put(record as never)) as { id: string; content: string }; } catch (error) {
    expect(error, "a refused hostile put must reject with an Error").toBeInstanceOf(Error);
    return error as Error;
  }
}

/** The whole life of one hostile record: put, read, update, park, reopen, restore, park again, purge-or-erase, reopen. */
async function lifecycle(at: Fixture, record: object, label: string, erase: boolean): Promise<boolean> {
  const store = at.open();
  const stored = await putOrRefusal(store, record);
  if (stored instanceof Error) { await expectClean(at, `${label}: refused put`); return false; }
  await expectClean(at, `${label}: put`);
  const read = await at.open().get(stored.id);
  expect(read, `${label}: the stored record reads back`).toBeDefined();
  expect(read!.content, `${label}: the content round-trips through the file`).toBe((record as { content: string }).content);
  const updated = await store.update(stored.id, { content: `${(record as { content: string }).content} second` } as never).catch((error: unknown) => { expect(error, `${label}: a refused update is an Error`).toBeInstanceOf(Error); return undefined; });
  await expectClean(at, `${label}: update`);
  expect(await at.open().get(stored.id), `${label}: the record survives the update`).toBeDefined();
  void updated;
  const parked = await store.tombstone(stored.id, { reason: "decay-eviction" });
  expect(parked, `${label}: tombstone parks the live record`).toBeDefined();
  await expectClean(at, `${label}: tombstone`);
  const listed = await at.open().listTombstones();
  expect(listed.map((entry) => entry.id), `${label}: a fresh object lists the parked id`).toContain(stored.id);
  await expectClean(at, `${label}: reopen and list`);
  const restored = await at.open().restore(stored.id);
  expect(restored, `${label}: restore puts the parked record back`).toBeDefined();
  await expectClean(at, `${label}: restore`);
  expect((await at.open().get(stored.id))?.content, `${label}: the restored record reads back`).toContain("ERASURE_CANARY");
  if (erase) {
    const receipt = await verifiablyDeleteMemory(at.open(), stored.id, FAST);
    expect(receipt.deleted, `${label}: the erase removes the record`).toBe(true);
    expect(receipt.verified, `${label}: the erase of a record with no damaged entry verifies`).toBe(true);
    expect(await at.open().get(stored.id), `${label}: the erased record is gone`).toBeUndefined();
  } else {
    await at.open().tombstone(stored.id, { reason: "decay-eviction" });
    await at.open().purgeTombstones({ all: true });
  }
  await expectClean(at, `${label}: ${erase ? "erase" : "purge"}`);
  await at.open().listTombstones();
  await expectClean(at, `${label}: final reopen`);
  return true;
}

for (const kind of KINDS) {
  describe(`A1 normal path, ${kind} store: hostile tenant text leaves no damaged entry`, () => {
    it("hostile content strings go through put, update, tombstone, restore and purge", async () => {
      const at = await fresh(kind);
      const accepted: boolean[] = [];
      for (const [label, text] of HOSTILE_STRINGS) accepted.push(await lifecycle(at, { ...base, content: text, tags: ["Ana"] }, `content ${label}`, false));
      expect(accepted.filter(Boolean).length, "most hostile content strings are stored, so the checks above ran on real records").toBeGreaterThanOrEqual(HOSTILE_STRINGS.length - 3);
    }, SLOW);

    it("hostile content strings go through a verifiable erase and the receipt verifies", async () => {
      const at = await fresh(kind);
      for (const [label, text] of HOSTILE_STRINGS) await lifecycle(at, { ...base, content: text, tags: ["Ana"] }, `erase of ${label}`, true);
    }, SLOW);

    it("hostile tags travel through the park and restore cycle", async () => {
      const at = await fresh(kind);
      for (const [label, text] of HOSTILE_STRINGS) await lifecycle(at, { ...base, content: `Ana tagged ERASURE_CANARY_30 ${label}`, tags: [text, "Ana", "\ud800"] }, `tags ${label}`, false);
    }, SLOW);

    it("hostile metadata strings travel through the park and restore cycle", async () => {
      const at = await fresh(kind);
      for (const [label, text] of HOSTILE_STRINGS) {
        await lifecycle(at, { ...base, content: `Ana metadata ERASURE_CANARY_31 ${label}`, tags: ["Ana"], metadata: { omegaRetentionClass: "operational", note: text, [text.slice(0, 40)]: text } }, `metadata ${label}`, false);
      }
    }, SLOW);

    it("own __proto__, constructor and toString metadata keys travel through the cycle", async () => {
      const at = await fresh(kind);
      await lifecycle(at, { ...base, content: "Ana proto keys ERASURE_CANARY_32", tags: ["__proto__", "constructor", "toString"], metadata: protoMetadata() }, "proto metadata", false);
      await lifecycle(at, { ...base, content: "Bo proto keys ERASURE_CANARY_33", tags: ["Bo"], metadata: protoMetadata() }, "proto metadata erase", true);
      expect(({} as { polluted?: string }).polluted, "the metadata did not pollute Object.prototype").toBeUndefined();
    }, SLOW);

    it("metadata nested one hundred levels deep either round-trips or is refused cleanly", async () => {
      const at = await fresh(kind);
      await lifecycle(at, { ...base, content: "Ana deep metadata ERASURE_CANARY_34", tags: ["Ana"], metadata: nestedMetadata(100) }, "nested metadata", false);
    }, SLOW);

    it("a 5 MB content string either round-trips through park and restore or is refused cleanly", async () => {
      const at = await fresh(kind);
      const huge = `Ana ERASURE_CANARY_35 \ud800 "q" \\ ${"x \u0000\"".repeat(Math.ceil((5 * 1024 * 1024) / 5))}`;
      await lifecycle(at, { ...base, content: huge, tags: ["Ana"] }, "5 MB content", false);
    }, SLOW);

    it("20000 tags and a 1 MB metadata value either round-trip through the cycle or are refused cleanly", async () => {
      const at = await fresh(kind);
      const tags = Array.from({ length: 20000 }, (_, index) => `tag-${index}-\ud800-"-\\`);
      await lifecycle(at, { ...base, content: "Ana many tags ERASURE_CANARY_36", tags }, "20000 tags", false);
      await lifecycle(at, { ...base, content: "Ana big metadata ERASURE_CANARY_37", tags: ["Ana"], metadata: { omegaRetentionClass: "operational", big: "m \ud800\"".repeat(256 * 1024) } }, "huge metadata", false);
    }, SLOW);

    it("concurrent puts of hostile records, then a park of each and a reopen, leave the dir clean", async () => {
      const at = await fresh(kind);
      const results = await Promise.all(HOSTILE_STRINGS.map(([label, text], index) => putOrRefusal(at.open(), { ...base, content: text, tags: [`t${index}`, text], metadata: { omegaRetentionClass: "operational", label, text } })));
      await expectClean(at, "concurrent puts");
      const ids = results.filter((entry): entry is { id: string; content: string } => !(entry instanceof Error)).map((entry) => entry.id);
      expect(ids.length, "at least one hostile record is accepted by the concurrent puts").toBeGreaterThan(0);
      await Promise.all(ids.map((id) => at.open().tombstone(id, { reason: "decay-eviction" })));
      await expectClean(at, "concurrent tombstones");
      expect((await at.open().listTombstones()).length, "every concurrently parked record is listed").toBe(ids.length);
      await Promise.all(ids.map((id) => at.open().restore(id)));
      await expectClean(at, "concurrent restores");
      for (const id of ids) expect(await at.open().get(id), `concurrent record ${id} reads back`).toBeDefined();
    }, SLOW);

    it("a tombstone and restore cycle repeated ten times with hostile text leaves the dir clean", async () => {
      const at = await fresh(kind);
      const [first] = await Promise.all([putOrRefusal(at.open(), { ...base, content: HOSTILE_STRINGS[0]![1], tags: ["Ana", "\ud800"], metadata: protoMetadata() })]);
      expect(first instanceof Error, "the hostile put is accepted").toBe(false);
      const id = (first as { id: string }).id;
      for (let round = 0; round < 10; round++) {
        await at.open().tombstone(id, { reason: "decay-eviction" });
        await expectClean(at, `cycle ${round} tombstone`);
        expect(await at.open().restore(id), `cycle ${round}: restore answers the record`).toBeDefined();
        await expectClean(at, `cycle ${round} restore`);
      }
    }, SLOW);

    it("tenant views carry hostile text through put, park, restore and a verifiable erase", async () => {
      const at = await fresh(kind);
      const store = at.open();
      const viewA = createTenantScopedMemoryStore(store as never, tenantA, { tenancy: "multi-tenant" });
      const viewB = createTenantScopedMemoryStore(store as never, tenantB, { tenancy: "multi-tenant" });
      const ids: Array<{ id: string; view: typeof viewA; org: string }> = [];
      for (const [label, text] of HOSTILE_STRINGS) {
        for (const [org, view] of [["org-a", viewA], ["org-b", viewB]] as const) {
          const record = await (view as unknown as FileMemoryStore).put({ ...base, orgId: org, content: text, tags: [text, "Ana"], metadata: { omegaRetentionClass: "operational", text } } as never).catch((error: unknown) => { expect(error, `${label}: a refused view put is an Error`).toBeInstanceOf(Error); return undefined; });
          if (record !== undefined) ids.push({ id: record.id, view, org });
        }
      }
      await expectClean(at, "view puts");
      expect(ids.length, "the views accept the hostile records").toBeGreaterThan(0);
      for (const { id, org } of ids.slice(0, 8)) {
        const identity = org === "org-a" ? tenantA : tenantB;
        expect(await store.tombstone(id, { reason: "decay-eviction", identity } as never), "the owner's identity parks the record").toBeDefined();
        expect(await store.restore(id, { identity } as never), "the owner's identity restores the record").toBeDefined();
        await expectClean(at, "view park and restore");
      }
      for (const { id, view } of ids) {
        const receipt = await verifiablyDeleteMemory(view as never, id, FAST);
        expect(receipt.verified, "a view's erase verifies while the store dir holds no damaged entry").toBe(true);
      }
      await expectClean(at, "view erases");
      await at.open().listTombstones();
      await expectClean(at, "reopen after view erases");
    }, SLOW);
  });
}

describe("A1 normal path: guards that no scenario relies on a damaged entry being tolerated", () => {
  it("a hostile record that holds the damaged-name literal does not make verifiablyDeleteMemory residual", async () => {
    const at = await fresh("clear");
    const record = await at.open().put({ ...base, content: "Ana ERASURE_CANARY_40 memory.json.tombstones.json.damaged-0123456789abcdef", tags: [".damaged-0123456789abcdef"] } as never);
    await at.open().tombstone(record.id, { reason: "decay-eviction" });
    const receipt = await verifiablyDeleteMemory(at.open(), record.id, FAST);
    expect(receipt.verified, "text that spells a damaged name is only text: the erase verifies").toBe(true);
    expect(receipt.physicalResidual, "no residual without a damaged entry in the dir").toBe(false);
    expect(JSON.stringify(receipt), "the receipt names no canary text").not.toContain("ERASURE_CANARY");
    await expectClean(at, "literal damaged name");
  });

  it("damagedSidecarsPresent, when the package exports it, is false for a store dir that only saw normal writes", async () => {
    const present = (tombstoneModule as { damagedSidecarsPresent?: (store: object) => Promise<boolean> }).damagedSidecarsPresent;
    if (typeof present !== "function") return; // the export is part of the fix; the dir checks above cover B
    for (const kind of KINDS) {
      const at = await fresh(kind);
      const record = await at.open().put({ ...base, content: HOSTILE_STRINGS[0]![1], tags: ["Ana"] } as never);
      await at.open().tombstone(record.id, { reason: "decay-eviction" });
      expect(await present(at.open()), `${kind} store: no damaged entry after a park`).toBe(false);
    }
  });
});
