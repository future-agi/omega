import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteVectorMemoryStore } from "../backends/memory-sqlite-vector.js";
import { KuzuLocalMemoryStore } from "../backends/memory-kuzu-local.js";
import {
  LanceDbMemoryStore,
  type LanceDbConnection,
  type LanceDbTable,
} from "../backends/memory-lancedb.js";
import { luhnValid, scanSecretsAndPii } from "../guards/index.js";
import type { LivingTenantBinding } from "../living/action-ledger.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { fakeKuzu, openFaiss } from "../pinned-stores.test-support.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { OmegaMemoryMcpServer } from "./memory-mcp-server.js";

const TENANT: LivingTenantBinding = { workspaceId: "ws-ids", scope: "workspace" };
const AT = "2026-01-01T00:00:00.000Z";

/** An id of `length` digits that passes the card check. */
function cardShapedId(length: number): string {
  const stem = "4".padEnd(length - 1, "1");
  for (let last = 0; last < 10; last += 1) if (luhnValid(`${stem}${last}`)) return `${stem}${last}`;
  throw new Error("no check digit");
}
const IDS = [13, 14, 15, 16, 17, 18, 19].map(cardShapedId);
const CARD = "4242 4242 4242 4242";

const record = (
  id: string,
  content = `Release lesson ${id.length}: deploy the staging lane before noon`,
): MemoryRecord => ({
  id,
  scope: "workspace",
  workspaceId: "ws-ids",
  kind: "semantic",
  content,
  tags: ["lesson"],
  importance: 0.7,
  metadata: {},
  createdAt: AT,
  updatedAt: AT,
});

/** A stand-in for a LanceDB connection: rows by table, found by the `id = '...'` predicate the store writes. */
function fakeLance(): LanceDbConnection {
  type Row = Record<string, unknown>;
  const tables = new Map<string, Row[]>();
  const named = (predicate: string, row: Row): boolean => {
    const id = /id = '(.*)'$/.exec(predicate)?.[1];
    return id === undefined || row["id"] === id;
  };
  const open = (name: string): LanceDbTable => {
    const rows = (): Row[] => tables.get(name) ?? [];
    const query = (keep: (row: Row) => boolean): ReturnType<LanceDbTable["query"]> => ({
      where: (predicate) => query((row) => named(predicate, row)),
      toArray: async () => rows().filter(keep),
    });
    const merge = {
      whenMatchedUpdateAll: () => merge,
      whenNotMatchedInsertAll: () => merge,
      execute: async (incoming: readonly Row[]) => {
        const ids = new Set(incoming.map((row) => row["id"]));
        tables.set(name, [...rows().filter((row) => !ids.has(row["id"])), ...incoming]);
      },
    };
    return {
      query: () => query(() => true),
      delete: async (predicate) =>
        tables.set(
          name,
          rows().filter((row) => !named(predicate, row)),
        ),
      mergeInsert: () => merge,
      optimize: async () => undefined, // these tables keep no old versions
    };
  };
  return {
    tableNames: async () => [...tables.keys()],
    openTable: async (name) => open(name),
    createTable: async (name, rows) => {
      tables.set(name, [...rows]);
      return open(name);
    },
  };
}

const directory = (): string => mkdtempSync(path.join(tmpdir(), "omega-ids-"));
const STORES: ReadonlyArray<readonly [string, () => Promise<MemoryStore>]> = [
  ["in-memory", async () => new InMemoryMemoryStore()],
  ["file", async () => new FileMemoryStore(path.join(directory(), "memory.json"))],
  [
    "sqlite vector",
    () => SqliteVectorMemoryStore.open(path.join(directory(), "memory.db"), { embedder: null }),
  ],
  ["faiss sidecar", () => openFaiss(directory())],
  [
    "kuzu local",
    () =>
      KuzuLocalMemoryStore.open(path.join(directory(), "kuzu"), { ...fakeKuzu(), embedder: null }),
  ],
  [
    "lancedb",
    () => LanceDbMemoryStore.open("memory://ids", { connection: fakeLance(), embedder: null }),
  ],
];

/** Saves records under the ids they carry, as an import or a program that chooses its own ids does. */
async function saveExact(store: MemoryStore, records: readonly MemoryRecord[]): Promise<void> {
  if (store instanceof InMemoryMemoryStore || store instanceof FileMemoryStore)
    return store.importPortableState({
      blocks: [],
      links: [],
      operations: [],
      records: [...records],
    });
  for (const held of records)
    await (store as unknown as { putExact(given: MemoryRecord): Promise<unknown> }).putExact(held);
}

function memoryTools(store: MemoryStore, defaultTenant: LivingTenantBinding = TENANT) {
  const server = new OmegaMemoryMcpServer({ store, defaultTenant });
  return async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const answer = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const { content } = answer!.result as { content: readonly [{ text: string }] };
    return JSON.parse(content[0].text) as Record<string, any>;
  };
}

describe("a memory tool shows the id a record is found by", () => {
  it("uses ids that the card check does take for a card number", () => {
    expect(IDS.map((id) => id.length)).toEqual([13, 14, 15, 16, 17, 18, 19]);
    for (const id of IDS)
      expect(scanSecretsAndPii(id).map((finding) => finding.detector)).toContain("pii.credit-card");
  });

  it.each(STORES)(
    "%s: a lesson with such an id is saved, listed, found, changed and forgotten by the id shown",
    async (_name, open) => {
      const store = await open();
      await saveExact(
        store,
        IDS.map((id) => record(id)),
      );
      const call = memoryTools(store);
      expect((await store.list()).map((held) => held.id).sort()).toEqual([...IDS].sort());

      const profile = await call("omega_profile");
      expect([...profile.profile.sourceRecordIds].sort()).toEqual([...IDS].sort());
      const found = await call("omega_recall", { query: "deploy staging lane", limit: 20 });
      const shown = (found.results as { id: string }[]).map((hit) => hit.id);
      expect([...shown].sort()).toEqual([...IDS].sort());

      const changed = "Changed lesson: deploy after noon";
      if (store instanceof InMemoryMemoryStore || store instanceof FileMemoryStore)
        await store.update(shown[0]!, { content: changed });
      else await saveExact(store, [record(shown[0]!, changed)]);
      expect((await store.list()).find((held) => held.id === shown[0])?.content).toBe(changed);
      for (const id of shown) {
        expect(await call("omega_forget", { recordId: id })).toMatchObject({
          recordId: id,
          erased: true,
        });
      }
      expect(await store.list()).toEqual([]);
    },
  );

  it("shows the ids in every part of an answer", async () => {
    const store = new InMemoryMemoryStore();
    const id = IDS[3]!;
    await saveExact(store, [
      record(id, "Harbor uses the staging lane. See [[Harbor]] and [[Nowhere]]."),
    ]);
    const call = memoryTools(store);
    const page = (await call("omega_compiled_page", { entity: "Harbor", includeMarkdown: false }))
      .page;
    expect(page.sourceRecordIds).toEqual([id]);
    expect(page.timeline.map((entry: { recordId: string }) => entry.recordId)).toEqual([id]);
    const issues = (await call("omega_doctor")).issues as { recordIds: string[] }[];
    expect(issues.flatMap((issue) => issue.recordIds)).toContain(id);
  });

  it("still masks a card number in the text, in a tag and in an id field inside the person's own text", async () => {
    const store = new InMemoryMemoryStore();
    const own = JSON.stringify({ id: "4111111111111111", recordId: "4111111111111111" });
    await saveExact(store, [
      { ...record(IDS[0]!, `The staging card is ${CARD}, ${own}`), tags: [CARD] },
    ]);
    const text = JSON.stringify(
      await memoryTools(store)("omega_recall", { query: `staging card ${CARD}` }),
    );
    expect(text).toContain(IDS[0]);
    expect(text).not.toContain(CARD);
    expect(text).not.toContain("4111111111111111");
    expect(text.match(/\[REDACTED:pii\.credit-card\]/g)).toHaveLength(5); // the query, the text (three times) and the tag
  });

  it("still masks a key or an email address that is used as an id", async () => {
    const key = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
    const store = new InMemoryMemoryStore();
    await saveExact(store, [record(key), record("ada@example.com")]);
    const text = JSON.stringify(
      await memoryTools(store)("omega_recall", { query: "deploy staging lane" }),
    );
    expect(text).not.toContain(key);
    expect(text).not.toContain("ada@example.com");
  });

  it("masks an id that is a secret only beside its key id, and shows the others", async () => {
    const secret = ["wJalrXUtnFEM4111111111111111", "bPxRfiCYabcd"].join("");
    const keyId = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    expect(scanSecretsAndPii(secret).map(({ detector }) => detector)).toEqual(["pii.credit-card"]);
    const store = new InMemoryMemoryStore();
    await saveExact(store, [record(secret), record(IDS[3]!), record(IDS[6]!)]);
    const found = await memoryTools(store)("omega_recall", {
      query: `deploy staging lane ${keyId}`,
      limit: 20,
    });
    expect(JSON.stringify(found)).not.toContain(secret);
    expect(JSON.stringify(found)).not.toContain(keyId);
    expect((found.results as { id: string }[]).map((hit) => hit.id).sort()).toEqual(
      [IDS[3]!, IDS[6]!, "[REDACTED:secret.aws-secret-access-key]"].sort(),
    );
  });

  it("puts many ids back in one pass over the answer", async () => {
    const answerOf = async (count: number): Promise<number> => {
      const ids = Array.from({ length: count * 10 }, (_, at) =>
        String(4_000_000_000_000_000 + at),
      ).filter(luhnValid);
      expect(ids).toHaveLength(count);
      const store = new InMemoryMemoryStore({ embedder: null });
      await saveExact(
        store,
        ids.map((id) => record(id, "Harbor uses the staging lane.")),
      );
      const replaceAll = String.prototype.replaceAll;
      let read = 0;
      String.prototype.replaceAll = function (this: string, ...args: [string, string]): string {
        read += this.length;
        return replaceAll.apply(this, args);
      } as typeof replaceAll;
      try {
        const { profile } = await memoryTools(store)("omega_profile");
        expect([...profile.sourceRecordIds].sort()).toEqual(ids);
      } finally {
        String.prototype.replaceAll = replaceAll;
      }
      return read;
    };
    // Characters read by a replaceAll over the answer: with one for each id it grew with the square of the count.
    expect(await answerOf(400)).toBeLessThanOrEqual(4 * (await answerOf(200)) * 0.75);
  });

  it("does not show again a card number given in place of an id", async () => {
    const answer = await memoryTools(new InMemoryMemoryStore())("omega_forget", {
      recordId: "4242424242424242",
    });
    expect(answer).toMatchObject({ erased: false, recordId: "[REDACTED:pii.credit-card]" });
  });

  it("erases by the id shown the links and the facts that point to the record", async () => {
    const store = new InMemoryMemoryStore();
    const id = IDS[3]!;
    const fact = {
      ...record("mem_fact", "The lane is staging"),
      metadata: { fact: { subject: "lane", object: "staging", sourceRecordIds: [id] } },
    };
    await saveExact(
      store,
      [record(id), record("mem_other", "Another thing"), fact].map((held) => ({
        ...held,
        orgId: "org-ids",
      })),
    );
    await store.createLink({ sourceId: "mem_other", targetId: id, kind: "supports" });
    const shown = (
      (
        await memoryTools(store, { ...TENANT, orgId: "org-ids" })("omega_recall", {
          query: "deploy staging lane before noon",
        })
      ).results as { id: string }[]
    ).map((hit) => hit.id);
    expect(shown).toContain(id);
    const receipt = await verifiablyDeleteMemory(store, id);
    expect(receipt).toMatchObject({ recordId: id, found: true, deleted: true });
    expect(receipt.cascadedLinkIds).toHaveLength(1);
    expect(await store.listLinks()).toEqual([]);
    expect((await store.list()).map((held) => held.id)).toEqual(["mem_other"]);
  });
});
