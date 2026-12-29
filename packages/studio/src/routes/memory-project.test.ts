// the project memory routes on a Studio server given a store (startStudioServer's projectMemory): answers match the
// OpenAPI document, a store that fails part way through a set erase answers counts to finish it, and no store answers 404.
// Deterministic fixture: an in-memory store with synthetic records, real HTTP.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { distillProceduralPlaybook, FileMemoryStore, FileSystemMediaVault, ingestMultimodalSource, InMemoryMemoryStore, recordActionEpisode, saveProceduralPlaybook, type MemoryStore } from "@omega/core";
import { checkResponse, studioAuthorization, studioOpenApiDocument } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** A store whose `delete` fails from the `failFrom`-th call on, as a file store whose lock times out part way would. */
class FailingStore extends InMemoryMemoryStore {
  deletes = 0;
  constructor(private readonly failFrom: number) { super(); }
  override async delete(...args: Parameters<InMemoryMemoryStore["delete"]>): ReturnType<InMemoryMemoryStore["delete"]> {
    this.deletes += 1;
    if (this.deletes >= this.failFrom) throw new Error("synthetic lock timeout at /private/path/chat-memory.json");
    return super.delete(...args);
  }
}

async function serve(projectMemory?: MemoryStore) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-project-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: { name: "memory-project-test", root: dir, source: "manifest", secretValues: [], entries: [] }, devStore,
    ...(projectMemory === undefined ? {} : { projectMemory }) });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return async (method: "GET" | "POST", url: string, body?: unknown) => {
    const response = await fetch(server.url + url, { method, headers: { authorization: studioAuthorization(server.token),
      ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    const checked = checkResponse(studioOpenApiDocument(), method.toLowerCase() as "get" | "post", url, response.status, response.headers.get("content-type") ?? "", text);
    expect(checked.violations, `${method} ${url}: ${response.status}`).toEqual([]);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, text };
  };
}

describe("project memory routes", () => {
  it("answer records, blocks and a set erase in the documented shapes", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "session", ownerId: "owner-a", sessionId: "s1", content: "Synthetic turn.", tags: ["conversation"], importance: 0.3, metadata: { turnRole: "user" } });
    await store.put({ scope: "user", ownerId: "owner-a", content: "Synthetic fact.", tags: ["user-fact"], importance: 0.8, metadata: { sessionId: "s2" } });
    const call = await serve(store);
    const records = await call("GET", "/studio/v1/memory/records?ownerId=owner-a");
    expect(records.status).toBe(200);
    expect((records.body.records as Array<Record<string, unknown>>).map((record) => [record.kind, record.sessionId]).sort()).toEqual([["fact", "s2"], ["user_turn", "s1"]]);
    expect((await call("GET", "/studio/v1/memory/blocks")).status).toBe(200);
    expect((await call("GET", "/studio/v1/memory/records?limit=501")).status).toBe(400);
    expect((await call("GET", "/studio/v1/memory/records?path=/etc")).status).toBe(400);
    // A session named in a record's metadata selects it, as the runtime writes owner-bound non-session records.
    const erased = await call("POST", "/studio/v1/memory/erase", { sessionIds: ["s2"] });
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({ erased: 1, verified: 1 });
    expect(await store.list()).toHaveLength(1);
  });

  it("a set erase takes the playbook that names no user and is made of a selected task, before the task", async () => {
    const asked: string[] = [];
    class Watched extends InMemoryMemoryStore {
      override async delete(...args: Parameters<InMemoryMemoryStore["delete"]>): ReturnType<InMemoryMemoryStore["delete"]> {
        asked.push(args[0]);
        return super.delete(...args);
      }
    }
    const store = new Watched();
    const place = (ownerId?: string) => ({ scope: "workspace", workspaceId: "shop", agentId: "omega-chat", strict: false, ...(ownerId === undefined ? {} : { ownerId }) }) as Parameters<typeof recordActionEpisode>[1];
    const tasks: Record<string, string> = {};
    for (const [owner, door] of [["owner-a", "red"], ["owner-b", "green"], [undefined, "blue"]] as const) {
      const { episode } = await recordActionEpisode(store, place(owner), { goal: `Paint the ${door} door`, actions: [{ tool: "shell", status: "ok" }], outcome: "success" });
      await saveProceduralPlaybook(store, place(), distillProceduralPlaybook([episode])!);
      tasks[door] = episode.recordId!;
    }
    const call = await serve(store);
    const erased = await call("POST", "/studio/v1/memory/erase", { ownerId: "owner-a" });
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({ erased: 2, verified: 2 });
    expect(asked.indexOf(tasks.red!)).toBe(1);
    const left = (await store.list()).map(({ content }) => /Paint the (\w+) door/u.exec(content)?.[1]);
    expect(left.sort()).toEqual(["blue", "blue", "green", "green"]);
  });

  it("a set erase that fails part way answers 503 with counts only, and erasing again finishes it", async () => {
    const store = new FailingStore(2);
    for (const n of [1, 2, 3]) await store.put({ scope: "session", ownerId: "owner-a", sessionId: `s${n}`, content: `Synthetic record ${n}.`, tags: [], importance: 0.5 });
    const call = await serve(store);
    const failed = await call("POST", "/studio/v1/memory/erase", { ownerId: "owner-a" });
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: { code: "storage_unavailable", message: expect.any(String), details: { selected: 3, erased: 1, kept: 2 } } });
    expect(failed.text).not.toContain("/private/path");
    expect(failed.text).not.toContain("Synthetic record");
    (store as { deletes: number }).deletes = -100;
    const finished = await call("POST", "/studio/v1/memory/erase", { ownerId: "owner-a" });
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ erased: 2, verified: 2 });
    expect(await store.list()).toEqual([]);
  });

  it("without a store each route answers 404 memory_store_not_configured", async () => {
    const call = await serve();
    for (const [method, url, body] of [["GET", "/studio/v1/memory/records", undefined], ["GET", "/studio/v1/memory/blocks", undefined],
      ["POST", "/studio/v1/memory/erase", { ownerId: "owner-a" }]] as const) {
      const answer = await call(method, url, body);
      expect(answer.status, url).toBe(404);
      expect((answer.body.error as { code: string }).code).toBe("memory_store_not_configured");
    }
  });
});

// The record's own kind (MemoryRecord.kind) reaches the wire as memoryKind, a property of its own beside `kind`.
describe("project memory records carry the record's memory kind", () => {
  const owned = { scope: "user", ownerId: "owner-k", importance: 0.5 } as const;
  const byContent = (body: Record<string, unknown>) =>
    Object.fromEntries((body.records as Array<Record<string, unknown>>).map((record) => [record.content, record]));

  it("semantic, procedural and preference records report memoryKind; a record without one omits it; kind keeps its values", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ ...owned, kind: "semantic", content: "Synthetic semantic note.", tags: ["user-fact"] });
    await store.put({ ...owned, kind: "procedural", content: "Synthetic procedure.", tags: [], metadata: { turnRole: "assistant" } });
    await store.put({ ...owned, kind: "preference", content: "Synthetic preference.", tags: [], metadata: { turnRole: "user" } });
    await store.put({ ...owned, kind: "episodic", content: "Synthetic episode.", tags: [] });
    await store.put({ ...owned, kind: "working", content: "Synthetic scratch line.", tags: [], metadata: { fact: "synthetic" } });
    await store.put({ ...owned, content: "Synthetic record without a kind.", tags: [] });
    const call = await serve(store);
    const answer = await call("GET", "/studio/v1/memory/records?ownerId=owner-k");
    expect(answer.status).toBe(200);
    const records = byContent(answer.body);
    expect(Object.fromEntries(Object.entries(records).map(([content, record]) => [content, [record.kind, record.memoryKind]]))).toEqual({
      "Synthetic semantic note.": ["fact", "semantic"],
      "Synthetic procedure.": ["assistant_reply", "procedural"],
      "Synthetic preference.": ["user_turn", "preference"],
      "Synthetic episode.": ["other", "episodic"],
      "Synthetic scratch line.": ["fact", "working"],
      "Synthetic record without a kind.": ["other", undefined]
    });
    expect(Object.hasOwn(records["Synthetic record without a kind."]!, "memoryKind")).toBe(false);
  });

  it("a kind outside MemoryKind, or one the record only inherits, is omitted", async () => {
    const store = new InMemoryMemoryStore();
    const known = await store.put({ ...owned, kind: "semantic", content: "Synthetic known kind.", tags: [] });
    const unknown = { ...(await store.put({ ...owned, content: "Synthetic unknown kind.", tags: [] })), kind: "tool_call" };
    const { kind: _kind, ...plain } = await store.put({ ...owned, kind: "procedural", content: "Synthetic inherited kind.", tags: [] });
    const inherited = Object.assign(Object.create({ kind: "procedural" }) as object, plain);
    vi.spyOn(store, "list").mockResolvedValue([known, unknown, inherited] as Awaited<ReturnType<InMemoryMemoryStore["list"]>>);
    const call = await serve(store);
    const records = byContent((await call("GET", "/studio/v1/memory/records?ownerId=owner-k")).body);
    expect(records["Synthetic known kind."]).toMatchObject({ kind: "other", memoryKind: "semantic" });
    for (const content of ["Synthetic unknown kind.", "Synthetic inherited kind."]) {
      expect(records[content], content).toMatchObject({ kind: "other" });
      expect(Object.hasOwn(records[content]!, "memoryKind"), content).toBe(false);
    }
  });
});

// `omega memory ingest` and `/ingest` keep the original PDF or image in the vault beside the memory file: a set erase takes it too.
describe("a set erase and the original files of an ingest", () => {
  const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 58>>stream
BT /F1 12 Tf 20 100 Td (The badge number is 4417.) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;

  async function project() {
    const root = mkdtempSync(path.join(tmpdir(), "omega-memory-project-files-")), omega = path.join(root, ".omega"), vaultDir = path.join(omega, "media-vault");
    mkdirSync(omega);
    const store = new FileMemoryStore(path.join(omega, "chat-memory.json"));
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({ project: { name: "memory-files-test", root, source: "manifest", secretValues: [], entries: [] }, devStore, projectMemory: store });
    cleanups.push(async () => { await server.close(); devStore.close(); rmSync(root, { recursive: true, force: true }); });
    const ingest = (id: string, workspaceId: string, into: MemoryStore = store, folder = vaultDir) => ingestMultimodalSource(
      { uri: "file:///badge.pdf", filename: "badge.pdf", bytes: new TextEncoder().encode(PDF) },
      { id, binding: { scope: "workspace", workspaceId, ownerId: `of-${workspaceId}` }, actor: "test" }, { store: into, vault: new FileSystemMediaVault(folder) });
    const blobs = () => !existsSync(vaultDir) ? [] : (readdirSync(vaultDir, { recursive: true }) as string[]).filter((name) => /\.(?:blob|json)$/u.test(name));
    const erase = async (body: unknown) => {
      const response = await fetch(`${server.url}/studio/v1/memory/erase`, { method: "POST", headers: { authorization: studioAuthorization(server.token), "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = await response.text();
      const checked = checkResponse(studioOpenApiDocument(), "post", "/studio/v1/memory/erase", response.status, response.headers.get("content-type") ?? "", text);
      expect(checked.violations).toEqual([]);
      return { status: response.status, body: JSON.parse(text) as { erased: number; verified: number; mediaFiles?: unknown; receipts: Array<Record<string, unknown>> }, text };
    };
    return { root, omega, vaultDir, store, ingest, blobs, erase };
  }

  it("erases the file with the memories made from it, and only theirs", async () => {
    const { root, store, ingest, blobs, erase } = await project();
    const { recordIds } = await ingest("badge", "shop");
    await ingest("badge", "bakery");
    await ingest("badge", "shop"); // again: the file's list keeps the old id
    expect(blobs()).toHaveLength(4);
    const { status, body, text } = await erase({ workspaceId: "shop" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ erased: 1, verified: 1, mediaFiles: [{ files: 1, erased: true }], receipts: [{ verified: true, mediaFiles: [{ files: 1, erased: true }] }] });
    expect(recordIds).toHaveLength(1);
    expect(blobs()).toHaveLength(2);
    expect((await store.list()).map(({ workspaceId }) => workspaceId)).toEqual(["bakery"]);
    expect(text).not.toContain(root);
    expect(text).not.toMatch(/[a-f0-9]{64}\.blob/u);
  });

  it("keeps a file that another memory uses, reads it as not verified, and erases it with that memory", async () => {
    const { store, ingest, blobs, erase } = await project();
    await ingest("one", "shop");
    await ingest("two", "shop");
    const [first, second] = await store.list();
    await store.update(first!.id, { metadata: { ...first!.metadata, sessionId: "s1" } });
    const kept = await erase({ sessionIds: ["s1"] });
    expect(kept.body).toMatchObject({ erased: 1, verified: 0, mediaFiles: [{ files: 1, recordIds: [first!.id], erased: false, reason: "another memory still uses it" }], receipts: [{ deleted: true, verified: false }] });
    expect(kept.text).not.toContain(second!.id);
    expect(blobs()).toHaveLength(2);
    expect((await erase({ workspaceId: "shop" })).body).toMatchObject({ erased: 1, verified: 1 });
    expect(blobs()).toEqual([]);
  });

  it("keeps a file that a memory of another store may use, and one whose list cannot be read", async () => {
    const { omega, vaultDir, ingest, blobs, erase } = await project();
    await ingest("badge", "shop", new FileMemoryStore(path.join(omega, "memory.json")));
    await ingest("badge", "shop");
    await ingest("badge", "bakery");
    expect((await erase({ workspaceId: "shop" })).body).toMatchObject({ verified: 0, mediaFiles: [{ erased: false, reason: "it lists a memory that this store does not hold, which another store may hold" }] });
    const list = (await new FileSystemMediaVault(vaultDir).list({ scope: "workspace", workspaceId: "bakery", ownerId: "of-bakery" }))[0]!;
    writeFileSync(path.join(vaultDir, blobs().find((name) => name.endsWith(".meta.json") && name.includes(list.artifactRef.split(":")[1]!))!), "{");
    expect((await erase({ workspaceId: "bakery" })).body).toMatchObject({ erased: 1, verified: 0, mediaFiles: [{ erased: false, reason: "the media vault of its tenant could not be read" }] });
    expect(blobs()).toHaveLength(4);
  });

  it("an erase that stops part way is finished by the next one, which does not confirm a file that is gone by then", async () => {
    const { store, ingest, blobs, erase } = await project();
    await ingest("badge", "shop");
    const stopped = vi.spyOn(store, "delete").mockRejectedValue(new Error("synthetic lock timeout"));
    expect((await erase({ workspaceId: "shop" })).status).toBe(503);
    stopped.mockRestore();
    expect(blobs()).toEqual([]);
    expect(await store.list()).toHaveLength(1);
    const { status, body } = await erase({ workspaceId: "shop" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ erased: 1, verified: 0, mediaFiles: [{ files: 1, erased: false, reason: expect.stringContaining("an erase that was stopped can have taken it before") as string }] });
    expect(await store.list()).toEqual([]);
  });

  it("does not read as verified when the file is in no vault of the project", async () => {
    const { root, ingest, erase } = await project();
    await ingest("badge", "shop", undefined, path.join(root, "elsewhere"));
    const { body } = await erase({ workspaceId: "shop" });
    expect(body).toMatchObject({ erased: 1, verified: 0, mediaFiles: [{ files: 1, erased: false }] });
  });

  it("answers as before when no original file belongs to the memories, and makes no vault", async () => {
    const { store, vaultDir, erase } = await project();
    await store.put({ scope: "workspace", workspaceId: "shop", content: "Synthetic fact.", tags: [], importance: 0.5 });
    const { body, text } = await erase({ workspaceId: "shop" });
    expect(Object.keys(body)).toEqual(["erased", "verified", "receipts"]);
    expect(text).not.toContain("mediaFiles");
    expect(existsSync(vaultDir)).toBe(false);
  });

  it("touches no file when the memory file is only read", async () => {
    const { store, ingest, blobs, erase } = await project();
    await ingest("badge", "shop");
    Object.assign(store, { fileRefusal: () => Object.assign(new Error("read only"), { name: "MemoryFileReadOnlyError" }) });
    const { status, text } = await erase({ workspaceId: "shop" });
    expect(status).toBe(503);
    expect(text).toContain("Nothing was erased");
    expect(blobs()).toHaveLength(2);
    expect(await store.list()).toHaveLength(1);
  });
});
