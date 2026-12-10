/**
 * An agent's memory conflict gate (`AgentSpec.memoryConflictPolicy`) follows the store's `tenancy` (S4b final verification,
 * H1). The gate lists every tenant's records with `allTenants: true` and reviews those the writer's identity may see. On a
 * `"multi-tenant"` store an id below the organization does not fix a tenant (organizations reuse them), so it keeps, of
 * those, only `global` records and records that name the writer's `orgId`: a writer that names no `orgId` (a run with
 * none) is reviewed against `global` records alone, and an org-named writer never against a record that names another
 * organization or none. At 3184c23a9 a run `{ userId: "ada" }` with no `orgId` was blocked by an open contradiction
 * between two of globex's ada records, and the tool result told the model their count; a run for ada@acme was blocked by
 * one between two ada records that name no organization. A `"single-org"` store is unchanged: the gate reviews what the
 * writer's identity may see, by the read law `list` and recall apply.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { InMemoryMemoryStore, type MemoryConnector, type MemoryTenancy } from "@omega/memory/stores";
import { createMemoryRecord as mintRecordAsPut, memorySnapshotBundleFingerprint as fingerprintOfBundle, type MemorySnapshotBundle as AdministratorBundle } from "@omega/memory/stores";
import { agent, runAgent } from "./framework.js";
import { memoryTools } from "./memory-tools.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-conflict-gate-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const base = { tags: ["conflict-gate"], importance: 0.5 };
const STORES: ReadonlyArray<readonly [string, (tenancy: MemoryTenancy) => Promise<MemoryConnector>]> = [
  ["InMemoryMemoryStore", async (tenancy) => new InMemoryMemoryStore({ embedder: null, tenancy })],
  ["SqliteMemoryStore", async (tenancy) => SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy })]
];

/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a corpus holding such records is
 * seeded as the platform administrator: on a `multi-tenant` store each record is minted as `put` mints it, then written with
 * the store's exact write (`putExact`, Vertex) or one snapshot restore (the in-memory and SQLite stores).
 */
async function putAllAsAdministrator(
  store: { put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> },
  inputs: ReadonlyArray<Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">>
): Promise<MemoryRecord[]> {
  const written: MemoryRecord[] = [];
  if ((store as { readonly tenancy?: unknown }).tenancy !== "multi-tenant") {
    for (const input of inputs) written.push(await store.put(input));
    return written;
  }
  const records = inputs.map((input) => mintRecordAsPut(input) as MemoryRecord);
  const exact = (store as { putExact?: (given: MemoryRecord) => Promise<MemoryRecord> }).putExact;
  if (typeof exact === "function") {
    for (const record of records) written.push(await exact.call(store, record));
    return written;
  }
  const snapshots = store as unknown as { exportSnapshot(): Promise<AdministratorBundle>; restoreSnapshot(bundle: AdministratorBundle): Promise<unknown> };
  const bundle = await snapshots.exportSnapshot();
  const all = [...bundle.records, ...records];
  // A restore places records in the organizations they name only from a bundle whose sha256-v3
  // fingerprint covers each orgId, so the administrator's seed is sealed as one.
  const sealed = { ...bundle, records: all, fingerprintVersion: "sha256-v3" as const };
  await snapshots.restoreSnapshot({ ...sealed, fingerprint: fingerprintOfBundle(sealed) });
  return records;
}

/** Two records with these ids that contradict each other: one open `contradicts` link. */
async function seedContradiction(store: MemoryConnector, ids: Omit<RecordInput, "content">): Promise<void> {
  const [paris, rome] = await putAllAsAdministrator(store, [{ ...ids, content: "Ada lives in Paris." }, { ...ids, content: "Ada lives in Rome." }]);
  await store.createLink({ sourceId: paris!.id, targetId: rome!.id, kind: "contradicts" });
}

/** A scripted model: calls `toolName` with `args` on its first turn, then echoes the tool result. */
function scripted(toolName: string, args: Record<string, string>): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const tool = [...request.messages].reverse().find((message) => message.role === "tool");
      if (tool === undefined) {
        return { content: "", toolCalls: [{ id: `call_${toolName}`, name: toolName, arguments: args }] };
      }
      const text = typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
      results.push(text);
      return { content: `done: ${text}` };
    }
  } as ModelProvider & { readonly results: string[] };
}

/** A model that answers at once, with no tool call. */
const answering: ModelProvider = {
  id: "scripted",
  supports: ["text"],
  async generate(): Promise<ModelResponse> {
    return { content: "Noted." };
  }
} as ModelProvider;

/** Whose records contradict: two of ada's `user` records in globex, in acme, naming no organization, or with `orgId: ""`; two `global` records. */
const PAIRS = {
  "globex's ada": { ...base, scope: "user", ownerId: "ada", orgId: "globex" },
  "acme's ada": { ...base, scope: "user", ownerId: "ada", orgId: "acme" },
  "ada naming no org": { ...base, scope: "user", ownerId: "ada" },
  'ada naming org ""': { ...base, scope: "user", ownerId: "ada", orgId: "" },
  global: { ...base, scope: "global" }
} as const satisfies Record<string, Omit<RecordInput, "content">>;
type Pair = keyof typeof PAIRS;
/** The run that saves a fact with `memory_remember`: `memoryTools` writes a `user` record with the run's `userId` and `orgId`. */
const WRITERS = {
  "ada@acme": { userId: "ada", orgId: "acme", sessionId: "monday" },
  "ada, no orgId": { userId: "ada", sessionId: "monday" },
  'ada, orgId ""': { userId: "ada", orgId: "", sessionId: "monday" }
} as const;
type Writer = keyof typeof WRITERS;
const EVERY_WRITER = Object.keys(WRITERS) as Writer[];

/**
 * The writers each pair's contradiction blocks. single-org: the read law since T1 (an ordinary identity naming no `orgId`
 * sees only records naming no organization, and `global` ones; one naming an `orgId`, records naming it or none).
 * multi-tenant: `global` records and those naming the writer's `orgId` (a non-empty string) only.
 */
const BLOCKED: Readonly<Record<MemoryTenancy, Readonly<Record<Pair, readonly Writer[]>>>> = {
  "single-org": {
    // T1: a run naming no orgId no longer sees a record that names an organization (globex, acme or "").
    "globex's ada": [],
    "acme's ada": ["ada@acme"],
    "ada naming no org": EVERY_WRITER,
    'ada naming org ""': ['ada, orgId ""'],
    global: EVERY_WRITER
  },
  "multi-tenant": {
    "globex's ada": [],
    "acme's ada": ["ada@acme"],
    "ada naming no org": [],
    'ada naming org ""': [],
    global: EVERY_WRITER
  }
};
const FACT = "Ada prefers aisle seats.";
const REFUSAL = "Memory write blocked by conflict policy (mode=strict, risk=critical): 1 open contradiction(s) exceed budget 0.";
/**
 * A `multi-tenant` store's `put` refuses a record that names no `orgId`, so a run naming none (or `""`) that
 * the gate admits is refused there instead: `memory_remember` answers with that refusal and nothing is stored.
 */
const PUT_REFUSED: Readonly<Record<MemoryTenancy, readonly Writer[]>> = { "single-org": [], "multi-tenant": ["ada, no orgId", 'ada, orgId ""'] };
const PUT_REFUSAL = "A put in a multi-tenant memory store writes one organization's record";

describe.each(STORES)("memory_remember on a %s with a strict memoryConflictPolicy", (_name, open) => {
  const cases = (["single-org", "multi-tenant"] as const).flatMap((tenancy) =>
    (Object.keys(PAIRS) as Pair[]).flatMap((pair) => EVERY_WRITER.map((writer) => [tenancy, pair, writer] as const))
  );
  it.each(cases)("%s: %s records contradict; a run for %s", async (tenancy, pair, writer) => {
    const store = await open(tenancy);
    await seedContradiction(store, PAIRS[pair]);
    const saver = scripted("memory_remember", { fact: FACT });
    await runAgent(
      agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools: memoryTools({ store }), memoryConflictPolicy: { mode: "strict" } }),
      "Remember: aisle seats.",
      { providers: [saver], memory: store, run: WRITERS[writer] }
    );
    const saved = (await store.list(undefined, { allTenants: true })).filter((record) => record.content === FACT);
    if (BLOCKED[tenancy][pair].includes(writer)) {
      expect(saver.results[0]).toContain(`"ok":false`);
      expect(saver.results[0]).toContain(REFUSAL);
      expect(saved).toEqual([]);
    } else if (PUT_REFUSED[tenancy].includes(writer)) {
      expect(saver.results[0]).toContain(`"ok":false`);
      expect(saver.results[0]).toContain(PUT_REFUSAL);
      expect(saver.results[0]).not.toContain("contradiction");
      expect(saved).toEqual([]);
    } else {
      expect(saver.results[0]).toContain(`"ok":true`);
      expect(saver.results[0]).not.toContain("contradiction");
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ scope: "user", ownerId: "ada", ...("orgId" in WRITERS[writer] ? { orgId: WRITERS[writer].orgId } : {}) });
    }
  });
});

describe.each(STORES)("an automatic conversation write on a %s with a strict memoryConflictPolicy", (_name, open) => {
  // Two organizations reuse the session id "monday" and the user id "ada": globex's notes in that session contradict.
  it.each([
    ["single-org", "ada@acme", true],
    // T1: a run naming no orgId no longer sees globex's session note, so nothing blocks it.
    ["single-org", "ada, no orgId", true],
    ["multi-tenant", "ada@acme", true],
    // The gate admits it (only global records and the writer's organization's gate a write), and put refuses it.
    ["multi-tenant", "ada, no orgId", false]
  ] as const)("%s: a run for %s is stored: %s", async (tenancy, writer, stored) => {
    const store = await open(tenancy);
    await seedContradiction(store, { ...base, scope: "session", sessionId: "monday", ownerId: "ada", orgId: "globex" });
    const output = await runAgent(
      agent({
        name: "Concierge",
        instructions: "Answer.",
        model: "scripted",
        memory: { enabled: true, scopes: ["session"], writeUserMessages: true },
        memoryConflictPolicy: { mode: "strict" }
      }),
      "I prefer aisle seats.",
      { providers: [answering], memory: store, run: WRITERS[writer] }
    );
    const saved = (await store.list(undefined, { allTenants: true })).filter((record) => record.content === "I prefer aisle seats.");
    expect(saved).toHaveLength(stored ? 1 : 0);
    expect(output.memoriesWritten.map((record) => record.content)).toEqual(stored ? ["I prefer aisle seats."] : []);
    if (stored) {
      expect(saved[0]).toMatchObject({ scope: "session", sessionId: "monday", ownerId: "ada", ...(writer === "ada@acme" ? { orgId: "acme" } : {}) });
    }
  });
});

/**
 * Ruling 71 (the ruling-58 repair check's note 2): the gate read the store's `tenancy` with `=== "multi-tenant"`, the one
 * tenancy read that bypassed `resolveMemoryTenancy`. A custom store (here a proxy over a `"single-org"` in-memory store, whose
 * own methods keep the inner store's tenancy) that kept `new String("multi-tenant")`, or another value, was reviewed as
 * `"single-org"`: a run naming no `orgId` was blocked by another organization's contradiction and told its count. The gate now
 * reads the value through `resolveMemoryTenancy`, before the store is read: `undefined`, `"single-org"` and `"multi-tenant"`
 * behave as before, and any other value fails the write with that function's `TypeError`.
 */
describe("the conflict gate reads a store's tenancy through resolveMemoryTenancy", () => {
  function keeping(tenancy: unknown): { readonly store: MemoryConnector; readonly reads: () => number } {
    const inner = new InMemoryMemoryStore({ embedder: null });
    let reads = 0;
    const store = new Proxy(inner, {
      get(target, key) {
        if (key === "tenancy") return tenancy;
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        return key !== "list" ? bound : (...args: unknown[]) => {
          reads += 1;
          return bound(...args);
        };
      }
    }) as unknown as MemoryConnector;
    return { store, reads: () => reads };
  }
  const TYPE_ERROR = 'A memory store\'s tenancy is "single-org" or "multi-tenant"';
  it.each([
    ["undefined", "blocked", undefined],
    ['"single-org"', "blocked", "single-org"],
    ['"multi-tenant"', "stored", "multi-tenant"],
    ['new String("multi-tenant")', "TypeError", new String("multi-tenant")],
    ['an object whose toString returns "multi-tenant"', "TypeError", { toString: () => "multi-tenant" }],
    ['"hosted"', "TypeError", "hosted"]
  ] as const)("a store keeping tenancy %s: a run for ada naming no orgId, with ada's org-less records contradicting, is %s", async (_label, outcome, tenancy) => {
    const { store, reads } = keeping(tenancy);
    // T1: an org-less run sees only org-less records, so the contradiction names no organization; single-org reviews it
    // (blocked) and multi-tenant does not (only global records and the writer's organization gate a write).
    await seedContradiction(store, PAIRS["ada naming no org"]);
    const saver = scripted("memory_remember", { fact: FACT });
    const before = reads();
    await runAgent(
      agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools: memoryTools({ store }), memoryConflictPolicy: { mode: "strict" } }),
      "Remember: aisle seats.",
      { providers: [saver], memory: store, run: WRITERS["ada, no orgId"] }
    );
    const listedDuringRun = reads() - before;
    const saved = (await store.list(undefined, { allTenants: true })).filter((record) => record.content === FACT);
    if (outcome === "stored") {
      expect(saver.results[0]).toContain(`"ok":true`);
      expect(saved).toHaveLength(1);
      return;
    }
    expect(saver.results[0]).toContain(`"ok":false`);
    expect(saved).toEqual([]);
    if (outcome === "blocked") {
      expect(saver.results[0]).toContain(REFUSAL);
      return;
    }
    // Refused before the gate lists the store: no contradiction is reviewed, so none is counted to the model.
    expect((JSON.parse(saver.results[0]!) as { error?: string }).error).toContain(TYPE_ERROR);
    expect(saver.results[0]).not.toContain("contradiction");
    expect(listedDuringRun).toBe(0);
  });
});
