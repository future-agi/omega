import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CogneeCompat } from "./compat/cognee.js";
import { SupermemoryCompat } from "./compat/supermemory.js";
import { ActionEpisodeLedger } from "./living/action-ledger.js";
import { OmegaMemoryMcpServer, type McpRemoteErasureAdapter } from "./mcp/memory-mcp-server.js";
import { registerRemoteMemoryMirror } from "./memory-deletion.js";
import { eraseOwnedMemories } from "./memory-owned-erasure.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryConnector,
  type MemoryStore,
} from "./stores/memory.js";

const TEXT = "Mia keeps the blue notebook in the zebra drawer";
const MARK = "zebra drawer";
const MIA = { orgId: "acme", workspaceId: "ws1", ownerId: "mia" } as const;
const ZOE = { orgId: "zed", workspaceId: "ws2", ownerId: "zoe" } as const;
const TENANT = { ...MIA, scope: "user" as const };
const record = (
  content = TEXT,
  who: { orgId: string; workspaceId: string; ownerId: string } = MIA,
) => ({
  kind: "semantic" as const,
  scope: "user" as const,
  content,
  tags: ["note"],
  importance: 0.5,
  ...who,
});

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
async function folder(): Promise<string> {
  const made = await mkdtemp(path.join(os.tmpdir(), "omega-owned-erasure-"));
  folders.push(made);
  return made;
}

type Store = MemoryStore & MemoryConnector;
interface Place {
  readonly store: Store;
  readonly reopen: () => Store;
  readonly bytes: () => Promise<string>;
}
const PLACES: readonly [string, () => Promise<Place>][] = [
  ["a file with encryption off", async () => filePlace({ encryption: false })],
  ["a file with encryption on", async () => filePlace({})],
  [
    "a store in memory",
    async () => {
      const store = new InMemoryMemoryStore();
      return { store, reopen: () => store, bytes: async () => "" };
    },
  ],
];
async function filePlace(options: { encryption?: false }): Promise<Place> {
  const dir = await folder(),
    open = () => new FileMemoryStore(path.join(dir, "memory.json"), options);
  const bytes = async () =>
    (
      await Promise.all(
        (
          await readdir(dir, { recursive: true, withFileTypes: true })
        )
          .filter((entry) => entry.isFile())
          .map((entry) => readFile(path.join(entry.parentPath, entry.name), "latin1")),
      )
    ).join("\n");
  return { store: open(), reopen: open, bytes };
}

/** Everything the store still holds, as text. */
async function held(store: Store): Promise<string> {
  return JSON.stringify([
    await store.list(),
    await store.listOperations(),
    await store.listLinks(),
    await store.listBlocks(),
  ]);
}
async function expectGone({ reopen, bytes }: Place): Promise<void> {
  expect(await bytes()).not.toContain(MARK);
  expect(await held(reopen())).not.toContain(MARK);
}

function tools(store: MemoryStore, remoteErasure?: McpRemoteErasureAdapter) {
  const server = new OmegaMemoryMcpServer({
    store,
    ...(remoteErasure !== undefined ? { remoteErasure } : {}),
  });
  return async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const answer = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { tenant: TENANT, ...args } },
    });
    const { content, isError } = answer!.result as {
      content: [{ text: string }];
      isError?: boolean;
    };
    return isError === true
      ? { toolError: content[0].text }
      : (JSON.parse(content[0].text) as Record<string, unknown>);
  };
}

describe.each(PLACES)("forgetting a memory in %s", (_name, make) => {
  it("omega_forget removes the text from the record, its history and its links", async () => {
    const place = await make(),
      { store } = place;
    const saved = await store.put(record()),
      other = await store.put(record("Something else"));
    await store.createLink({
      sourceId: saved.id,
      targetId: other.id,
      kind: "supports",
      metadata: { note: TEXT },
    });
    expect(await held(store)).toContain(MARK);
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toEqual({
      recordId: saved.id,
      erased: true,
      verified: true,
      cryptographicErasure: false,
    });
    await expectGone(place);
    expect((await store.list()).map(({ id }) => id)).toEqual([other.id]);
  });

  it("Supermemory forget and forgetAll remove the texts", async () => {
    const place = await make(),
      compat = new SupermemoryCompat(place.store);
    const first = await compat.add({ content: TEXT, containerTag: "mia" });
    expect(await compat.forget({ id: first.id, containerTag: "mia" })).toEqual({
      erased: true,
      erasedCount: 1,
      containerTag: "mia",
      cryptographicErasure: false,
      verified: true,
    });
    await expectGone(place);
    await compat.add({ content: TEXT, containerTag: "mia" });
    await compat.add({ content: `${TEXT}, on the left`, containerTag: "mia" });
    expect(await compat.forgetAll({ containerTag: "mia" })).toEqual({
      erased: true,
      erasedCount: 2,
      containerTag: "mia",
      cryptographicErasure: false,
      verified: true,
    });
    await expectGone(place);
    expect(await compat.forgetAll({ containerTag: "mia" })).toEqual({
      erased: false,
      erasedCount: 0,
      containerTag: "mia",
      cryptographicErasure: false,
      verified: false,
    });
  });

  it("Cognee prune removes the texts of its dataset only", async () => {
    const place = await make(),
      compat = new CogneeCompat(place.store, { defaultTenant: TENANT });
    await compat.add([TEXT, `${TEXT}, on the left`]);
    await compat.add("Harbor uses the staging lane", { datasetName: "other" });
    expect(await compat.prune()).toMatchObject({
      erasedCount: 2,
      cryptographicErasure: false,
      verified: true,
    });
    await expectGone(place);
    expect(await held(place.store)).toContain("staging lane");
  });

  it("eraseEpisode removes the texts of the episode", async () => {
    const place = await make(),
      ledger = new ActionEpisodeLedger(place.store, TENANT);
    const { episode } = await ledger.recordEpisode({
      goal: TEXT,
      actions: [{ tool: "bash", status: "ok" }],
      outcome: "success",
    });
    const note = await place.store.put(record("Not an episode"));
    expect(await ledger.eraseEpisode(note.id)).toBe(false);
    expect(await ledger.eraseEpisode(episode.episodeId)).toBe(true);
    await expectGone(place);
    expect(await ledger.eraseEpisode(episode.episodeId)).toBe(false);
  });

  it("a later forget removes the text that an earlier delete left in the history", async () => {
    const place = await make(),
      saved = await place.store.put(record());
    await place.store.delete(saved.id, { identity: MIA, redactContent: true });
    expect(await held(place.store)).toContain(MARK);
    expect(await tools(place.reopen())("omega_forget", { recordId: saved.id })).toMatchObject({
      erased: true,
      verified: true,
    });
    await expectGone(place);
  });

  it("answers the same for an unknown id and for another tenant's, and leaves that one", async () => {
    const { store } = await make(),
      forget = tools(store);
    const live = await store.put(record(TEXT, ZOE)),
      gone = await store.put(record(`${TEXT} too`, ZOE));
    await store.delete(gone.id, { identity: ZOE });
    const before = await held(store);
    const answers = [];
    for (const recordId of ["mem_unknown", live.id, gone.id])
      answers.push({ ...(await forget("omega_forget", { recordId })), recordId: "" });
    expect(answers[0]).toMatchObject({
      erased: false,
      verified: false,
      cryptographicErasure: false,
    });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(await held(store)).toBe(before);
  });

  it("keeps a record that now has the id of an erased one", async () => {
    const { store } = await make(),
      saved = await store.put(record());
    await store.delete(saved.id, { identity: MIA, redactContent: true });
    // The id again, now as another tenant's record.
    const held = { ...saved, ...ZOE, content: "Zoe keeps a red folder" },
      list = store.list.bind(store);
    store.list = async (filter, options) => {
      const identity = options?.identity as { orgId?: string } | undefined;
      const own = await list(filter, options);
      return identity === undefined || identity.orgId === ZOE.orgId ? [...own, held] : own;
    };
    const erased: string[] = [],
      remove = store.delete.bind(store);
    store.delete = async (id, ...rest) => {
      erased.push(id);
      return await remove(id, ...rest);
    };
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject({
      erased: false,
      reason: expect.stringContaining("not found"),
    });
    expect(erased).toEqual([]);
  });

  it("prune and omega_forget erase an evicted record too", async () => {
    const place = await make(),
      { store } = place,
      compat = new CogneeCompat(store, { defaultTenant: TENANT });
    const evict = async (id: string) =>
      await (
        store as unknown as { tombstone(id: string, options: { reason: string }): Promise<unknown> }
      ).tombstone(id, { reason: "decay-eviction" });
    await evict((await compat.add([TEXT])).recordIds[0]!);
    expect(await store.list()).toEqual([]);
    expect(await compat.prune()).toMatchObject({ erasedCount: 1, verified: true });
    await expectGone(place);
    const saved = await store.put(record());
    await evict(saved.id);
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject({
      erased: true,
      verified: true,
    });
    await expectGone(place);
    expect(
      await (
        store as unknown as { listTombstones(options: object): Promise<unknown[]> }
      ).listTombstones({ allTenants: true }),
    ).toEqual([]);
  });

  it("keeps a shared record", async () => {
    const { store } = await make();
    const shared = await store.put({
      kind: "semantic",
      scope: "global",
      content: TEXT,
      tags: [],
      importance: 0.5,
    });
    expect(await tools(store)("omega_forget", { recordId: shared.id })).toMatchObject({
      erased: false,
    });
    expect((await store.list()).map(({ id }) => id)).toEqual([shared.id]);
  });

  it("names another memory of the same person that holds the same text", async () => {
    const { store } = await make(),
      forget = tools(store);
    const first = await store.put(record()),
      second = await store.put(record());
    expect(await forget("omega_forget", { recordId: first.id })).toMatchObject({
      erased: true,
      verified: false,
      reason: expect.stringContaining("another record"),
    });
    expect(await forget("omega_forget", { recordId: second.id })).toMatchObject({
      erased: true,
      verified: true,
    });
    expect(await held(store)).not.toContain(MARK);
  });

  it("is no success while the history of another memory of that person holds the text", async () => {
    const { store } = await make();
    const own = () => {
      const { orgId: _orgId, ...rest } = record();
      return rest;
    };
    await store.put(own());
    const deleted = await store.put(own());
    await store.delete(deleted.id);
    const last = await store.put(own());
    expect(await eraseOwnedMemories(store, MIA, [last.id])).toEqual([
      {
        recordId: last.id,
        recordDeleted: true,
        erased: false,
        verified: false,
        reason: expect.any(String),
      },
    ]);
    expect(
      (await eraseOwnedMemories(store, MIA, () => true)).map(({ verified }) => verified),
    ).not.toContain(false);
    expect(await held(store)).not.toContain(MARK);
  });

  it("counts a memory of the same person in another scope, and tells nothing about other people's", async () => {
    const { store } = await make();
    const first = await store.put(record()),
      zoe = await store.put(record(TEXT, { ...MIA, ownerId: "zoe" }));
    expect(await eraseOwnedMemories(store, MIA, [first.id])).toEqual([
      { recordId: first.id, recordDeleted: true, erased: true, verified: true },
    ]);
    const second = await store.put(record());
    await store.put({ ...record(), scope: "workspace" });
    expect(await eraseOwnedMemories(store, MIA, [second.id])).toMatchObject([
      { erased: true, verified: false, reason: expect.stringContaining("another record") },
    ]);
    expect((await store.list()).map(({ id }) => id)).toContain(zoe.id);
  });
});

describe("an erase that is not confirmed", () => {
  /** A store that has records and a delete, and no way to clean its history. */
  function withoutHistoryStep(): Store {
    const store = new InMemoryMemoryStore();
    Object.defineProperty(store, "redactMemoryOperations", { value: undefined });
    return store;
  }

  it("is no success when the store cannot clean its history", async () => {
    const store = withoutHistoryStep(),
      saved = await store.put(record());
    const answer = await tools(store)("omega_forget", { recordId: saved.id });
    expect(answer).toMatchObject({
      erased: false,
      recordDeleted: true,
      verified: false,
      cryptographicErasure: false,
      reason: expect.any(String),
    });
    expect(JSON.stringify(answer)).not.toContain(MARK);
    const compat = new SupermemoryCompat(withoutHistoryStep());
    const { id } = await compat.add({ content: TEXT, containerTag: "mia" });
    expect(await compat.forgetAll({ containerTag: "mia" })).toMatchObject({
      erased: false,
      erasedCount: 0,
      verified: false,
      unfinished: [{ recordId: id, recordDeleted: true, reason: expect.any(String) }],
    });
  });

  it("says so when the store fails after the record is gone, and names no message of the error", async () => {
    const store = new InMemoryMemoryStore(),
      saved = await store.put(record()),
      remove = store.delete.bind(store);
    store.delete = async (...args: Parameters<typeof remove>) => {
      await remove(...args);
      throw Object.assign(new Error(`failed at /private/${MARK}`), {
        code: "MEMORY_DREAM_RECEIPT_SCRUB_FAILED",
      });
    };
    const answer = await tools(store)("omega_forget", { recordId: saved.id });
    expect(answer).toMatchObject({
      erased: false,
      recordDeleted: true,
      verified: false,
      reason: expect.stringContaining("MEMORY_DREAM_RECEIPT_SCRUB_FAILED"),
    });
    expect(JSON.stringify(answer)).not.toContain(MARK);
  });

  it("does not let one failing memory hide the others", async () => {
    const store = new InMemoryMemoryStore(),
      compat = new SupermemoryCompat(store),
      remove = store.delete.bind(store);
    const ids: string[] = [];
    for (const name of ["one", "two", "three"])
      ids.push((await compat.add({ content: `${name}: ${TEXT}`, containerTag: "mia" })).id);
    store.delete = async (id, ...rest) => {
      if (id === ids[1]) throw new Error("refused");
      return await remove(id, ...rest);
    };
    const answer = await compat.forgetAll({ containerTag: "mia" });
    expect(answer).toMatchObject({ erased: false, verified: false });
    expect(answer.unfinished).toContainEqual({
      recordId: ids[1],
      recordDeleted: false,
      reason: expect.any(String),
    });
    expect((await store.list()).map(({ id }) => id)).toEqual([ids[1]]);
    expect(answer.erasedCount + answer.unfinished!.length).toBe(3);
  });

  it("throws the store's error when nothing was erased", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put(record());
    store.delete = async () => {
      throw new Error("read only");
    };
    await expect(eraseOwnedMemories(store, MIA, [saved.id])).rejects.toThrow("read only");
    expect(await store.list()).toHaveLength(1);
  });

  it("asks a remote mirror once and passes its answer on", async () => {
    const store = new InMemoryMemoryStore(),
      saved = await store.put(record()),
      asked: string[] = [];
    registerRemoteMemoryMirror(store, {
      label: "copy",
      eraseAndVerify: async ({ recordId }) => {
        asked.push(recordId);
        return { erased: true, verified: false, detail: "not looked at" };
      },
    });
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject({
      erased: true,
      verified: false,
      remoteVerified: false,
      remoteResidual: true,
      remoteDetail: "copy: not looked at",
      reason: expect.any(String),
    });
    expect(asked).toEqual([saved.id]);
    expect(await held(store)).not.toContain(MARK);
  });

  it("keeps the fields of the remote adapter", async () => {
    const store = new InMemoryMemoryStore(),
      saved = await store.put(record());
    expect(
      await tools(store, {
        eraseRecord: async () => ({ erased: true, verified: true, residualHits: 0 }),
      })("omega_forget", { recordId: saved.id }),
    ).toEqual({
      recordId: saved.id,
      erased: true,
      verified: true,
      remoteErased: true,
      remoteVerified: true,
      remoteResidualHits: 0,
      cryptographicErasure: false,
    });
  });
});

describe("a store that organizations share", () => {
  async function shared(): Promise<Store> {
    return new FileMemoryStore(path.join(await folder(), "memory.json"), {
      tenancy: "multi-tenant",
    });
  }

  it("removes the text from the record and its history", async () => {
    const store = await shared(),
      saved = await store.put(record(), { identity: MIA });
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toEqual({
      recordId: saved.id,
      erased: true,
      verified: true,
      cryptographicErasure: false,
    });
    expect(JSON.stringify(await store.listOperations())).not.toContain(MARK);
  });

  it("is no success while a link of the record stays", async () => {
    const store = await shared(),
      saved = await store.put(record(), { identity: MIA }),
      other = await store.put(record("Something else"), { identity: MIA });
    await store.createLink({ sourceId: saved.id, targetId: other.id, kind: "supports" });
    const unfinished = {
      erased: false,
      recordDeleted: true,
      verified: false,
      reason: expect.any(String),
    };
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject(unfinished);
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject(unfinished);
    for (const link of await store.listLinks()) await store.deleteLink(link.id);
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject({
      erased: true,
      verified: true,
    });
    expect(JSON.stringify(await store.listOperations())).not.toContain(MARK);
  });
});

describe.each([
  ["single-org", "memory"],
  ["multi-tenant", "memory"],
  ["multi-tenant", "file"],
] as const)("a remote copy that fails first (%s, %s)", (tenancy, kind) => {
  it("is asked again by the next forget of the id, and only for the owner", async () => {
    const store: Store =
      kind === "file"
        ? new FileMemoryStore(path.join(await folder(), "memory.json"), { tenancy })
        : new InMemoryMemoryStore({ tenancy });
    let up = false;
    const asked: string[] = [];
    registerRemoteMemoryMirror(store, {
      label: "copy",
      eraseAndVerify: async ({ recordId }) => {
        asked.push(recordId);
        if (!up) throw new Error("down");
        return { erased: true, verified: true };
      },
    });
    const forgotten = await store.put(record(), { identity: MIA });
    const failed = {
      erased: true,
      verified: false,
      remoteResidual: true,
      remoteDetail: "copy: down",
    };
    for (let time = 0; time < 2; time += 1)
      expect(await eraseOwnedMemories(store, MIA, [forgotten.id])).toMatchObject([failed]);
    const deleted = await store.put(record("Something else"), { identity: MIA });
    await store.delete(deleted.id, { identity: MIA, redactContent: true });
    expect(await eraseOwnedMemories(store, MIA, [deleted.id])).toMatchObject([failed]);
    expect(asked).toEqual([forgotten.id, forgotten.id, deleted.id]);
    expect(await eraseOwnedMemories(store, ZOE, [forgotten.id])).toEqual([]);
    expect(await eraseOwnedMemories(store, MIA, ["mem_unknown"])).toEqual([]);
    expect(asked).toHaveLength(3);
    up = true;
    expect(await tools(store)("omega_forget", { recordId: forgotten.id })).toMatchObject({
      erased: true,
      verified: true,
      remoteVerified: true,
    });
  });
});

describe("a store that organizations share, beside other memories of the person", () => {
  const places = [
    ["in memory", async () => new InMemoryMemoryStore({ tenancy: "multi-tenant" })],
    [
      "in a file",
      async () =>
        new FileMemoryStore(path.join(await folder(), "memory.json"), { tenancy: "multi-tenant" }),
    ],
  ] as const;

  it.each(places)(
    "names one that holds the text, or whose history does, %s",
    async (_name, open) => {
      const store: Store = await open();
      const [first, second, third] = [
        await store.put(record(), { identity: MIA }),
        await store.put(record(), { identity: MIA }),
        await store.put(record(), { identity: MIA }),
      ];
      await store.put(record(TEXT, ZOE), { identity: ZOE });
      expect(await eraseOwnedMemories(store, MIA, [first.id])).toMatchObject([
        { erased: true, verified: false, reason: expect.stringContaining("another record") },
      ]);
      expect(
        await store.update!(third.id, { content: "Something else" }, { identity: MIA }),
      ).toMatchObject({ id: third.id });
      expect(await eraseOwnedMemories(store, MIA, [second.id])).toMatchObject([
        { recordDeleted: true, erased: false, verified: false },
      ]);
      expect(await eraseOwnedMemories(store, MIA, [third.id])).toMatchObject([
        { erased: true, verified: true },
      ]);
    },
  );

  it("confirms the erase while the person saves another memory", async () => {
    const store = await places[1][1]();
    for (let round = 0; round < 5; round += 1) {
      const saved = await store.put(record(), { identity: MIA });
      const [answer] = await Promise.all([
        tools(store)("omega_forget", { recordId: saved.id }),
        store.put(record(`Something else ${round}`), { identity: MIA }),
      ]);
      expect(answer).toMatchObject({ erased: true, verified: true });
    }
  });
});

describe("a store with no change history", () => {
  it("confirms the record alone and says so", async () => {
    const inner = new InMemoryMemoryStore();
    const store: MemoryStore = {
      put: inner.put.bind(inner),
      list: inner.list.bind(inner),
      search: inner.search.bind(inner),
      delete: inner.delete.bind(inner),
    };
    const saved = await store.put(record());
    expect(await tools(store)("omega_forget", { recordId: saved.id })).toMatchObject({
      erased: true,
      verified: false,
      cryptographicErasure: false,
      reason: expect.stringContaining("no change history"),
    });
    expect(await store.list()).toEqual([]);
  });
});
