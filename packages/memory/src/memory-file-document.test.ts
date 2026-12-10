/**
 * What a FileMemoryStore does with the bytes it finds on disk:
 *
 *   cap:567  a JSON file that is not a memory document is refused, never replaced;
 *   cap:568  entries it cannot read are reported by `loadReport()` and kept in the file on the next write;
 *   cap:557  records another writer adds reach this instance's reads without this instance writing.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, MemoryDocumentFormatError } from "./stores/memory.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchFile(name = "memory.json"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-document-"));
  dirs.push(dir);
  return path.join(dir, name);
}

const fact = (content: string) =>
  ({ scope: "workspace" as const, workspaceId: "acme", content, tags: [], importance: 0.5 });
const query = (text: string) => ({ text, scopes: ["workspace" as const], workspaceId: "acme" });

describe("a FileMemoryStore pointed at a JSON file that is not a memory document", () => {
  it.each(["records", "blocks", "links", "operations"])("refuses non-array %s without changing the file", async (list) => {
    for (const value of [{ original: "keep me" }, null, "not an array", 42]) {
      const filePath = await scratchFile();
      const original = JSON.stringify({ version: 2, [list]: value });
      await writeFile(filePath, original);
      const store = fileStore(filePath);
      await expect(store.list()).rejects.toBeInstanceOf(MemoryDocumentFormatError);
      await expect(store.put(fact("one"))).rejects.toBeInstanceOf(MemoryDocumentFormatError);
      expect(await readFile(filePath, "utf8")).toBe(original);
    }
  });

  it("refuses to read or write it, and leaves the file as it was", async () => {
    const filePath = await scratchFile("settings.json");
    const original = '{"hello":"world"}\n';
    await writeFile(filePath, original);
    const store = fileStore(filePath);
    await expect(store.list()).rejects.toBeInstanceOf(MemoryDocumentFormatError);
    await expect(store.put(fact("one"))).rejects.toMatchObject({ code: "MEMORY_DOCUMENT_FOREIGN", filePath });
    expect(await readFile(filePath, "utf8")).toBe(original);
  });

  it("refuses a JSON array of things that are not memory records, and a bare JSON value", async () => {
    for (const body of ['[{"name":"x"}]', '"just a string"', "42"]) {
      const filePath = await scratchFile();
      await writeFile(filePath, body);
      await expect(fileStore(filePath).list()).rejects.toBeInstanceOf(MemoryDocumentFormatError);
      expect(await readFile(filePath, "utf8")).toBe(body);
    }
  });

  it("still treats an empty object or an empty array as an empty store", async () => {
    for (const body of ["{}", "[]"]) {
      const filePath = await scratchFile();
      await writeFile(filePath, body);
      const store = fileStore(filePath);
      expect(await store.list()).toEqual([]);
      await store.put(fact("first"));
      expect((await fileStore(filePath).list()).map((record) => record.content)).toEqual(["first"]);
    }
  });
});

describe("restoreSnapshot over a file the store refuses to read", () => {
  async function backup() {
    const source = new InMemoryMemoryStore();
    const kept = await source.put(fact("restored from the backup"));
    return { kept, bundle: await source.exportSnapshot() };
  }

  it("replaces a damaged memory document, whose records is not a list, and says so on the receipt", async () => {
    const filePath = await scratchFile();
    await writeFile(filePath, JSON.stringify({ version: 2, records: null, operations: [] }));
    await expect(fileStore(filePath).list()).rejects.toMatchObject({ name: "MemoryDocumentFormatError", kind: "damaged" });

    const { kept, bundle } = await backup();
    const store = fileStore(filePath);
    await store.restoreSnapshot(bundle);

    expect((await fileStore(filePath).list()).map((record) => record.id)).toEqual([kept.id]);
    const receipt = (await store.listOperations()).find((operation) => operation.kind === "snapshot.restore");
    expect(receipt?.metadata).toMatchObject({ priorDocumentUnreadable: true });
  });

  it("still refuses a foreign JSON file and leaves it byte for byte", async () => {
    const filePath = await scratchFile("settings.json");
    const original = '{"hello":"world"}\n';
    await writeFile(filePath, original);
    const { bundle } = await backup();

    await expect(fileStore(filePath).restoreSnapshot(bundle)).rejects.toMatchObject({
      name: "MemoryDocumentFormatError",
      kind: "foreign"
    });
    expect(await readFile(filePath, "utf8")).toBe(original);
  });
});

describe("a FileMemoryStore with entries it cannot read", () => {
  it("reports them by id and reason, and keeps them in the file across later writes", async () => {
    const filePath = await scratchFile();
    const writer = fileStore(filePath);
    const edited = await writer.put(fact("edited by hand"));
    await writer.put(fact("kept"));
    const document = JSON.parse(await readFile(filePath, "utf8")) as { records: Record<string, unknown>[] };
    document.records.find((record) => record.id === edited.id)!.importance = "high";
    await writeFile(filePath, JSON.stringify(document, null, 2));

    const reopened = fileStore(filePath);
    expect(reopened.loadReport()).toBeUndefined(); // nothing read yet
    expect((await reopened.list()).map((record) => record.content)).toEqual(["kept"]);
    const report = reopened.loadReport();
    expect(report?.unreadable).toEqual([
      { list: "records", index: 0, id: edited.id, reason: "importance must be a number" }
    ]);

    await reopened.put(fact("an unrelated write"));
    const onDisk = JSON.parse(await readFile(filePath, "utf8")) as { records: { id: string; importance: unknown }[] };
    const preserved = onDisk.records.find((record) => record.id === edited.id);
    expect(preserved?.importance).toBe("high");
    expect(onDisk.records).toHaveLength(3);
  });

  it("reports nothing when every entry is readable", async () => {
    const filePath = await scratchFile();
    await fileStore(filePath).put(fact("clean"));
    const reopened = fileStore(filePath);
    await reopened.list();
    expect(reopened.loadReport()).toEqual({ path: filePath, unreadable: [] });
  });
});

describe("a FileMemoryStore reading while another instance writes", () => {
  it("reconciles all committed collections after an external empty snapshot replacement", async () => {
    const filePath = await scratchFile();
    const reader = fileStore(filePath);
    const record = await reader.put(fact("old record"));
    const block = await reader.createBlock({ scope: "workspace", workspaceId: "acme", label: "old", content: "old block" });
    await reader.createLink({ sourceId: record.id, targetId: block.id, kind: "about" });
    const empty = await new InMemoryMemoryStore().exportSnapshot({ includeOperations: false });
    await fileStore(filePath).restoreSnapshot(empty, { replaceOperations: true });
    expect(await reader.list()).toEqual([]);
    expect(await reader.listBlocks()).toEqual([]);
    expect(await reader.listLinks()).toEqual([]);
    expect((await reader.listOperations()).map((op) => op.kind)).toEqual(["snapshot.restore"]);
    await reader.put(fact("new record"));
    expect((await fileStore(filePath).list()).map((item) => item.content)).toEqual(["new record"]);
    expect(await reader.listBlocks()).toEqual([]);
    expect(await reader.listLinks()).toEqual([]);
  });

  it("stops serving a cached record made unreadable externally and preserves only its invalid copy", async () => {
    const filePath = await scratchFile();
    const reader = fileStore(filePath);
    const record = await reader.put(fact("cached record"));
    const document = JSON.parse(await readFile(filePath, "utf8"));
    document.records[0].importance = "invalid";
    await writeFile(filePath, JSON.stringify(document));
    expect(await reader.list()).toEqual([]);
    expect(await reader.search(query("cached"))).toEqual([]);
    expect(reader.loadReport()?.unreadable[0]?.id).toBe(record.id);
    await reader.put(fact("new record"));
    const disk = JSON.parse(await readFile(filePath, "utf8"));
    expect(disk.records.filter((item: { id: string }) => item.id === record.id)).toEqual([document.records[0]]);
  });

  it("sees the other writer's record without writing itself", async () => {
    const filePath = await scratchFile();
    const a = fileStore(filePath);
    const b = fileStore(filePath);
    await a.put(fact("written by A first"));
    expect(await a.search(query("written"))).toHaveLength(1);

    await b.put(fact("written by B afterwards"));
    const seen = (await a.search(query("written"))).map((result) => result.record.content).sort();
    expect(seen).toEqual(["written by A first", "written by B afterwards"]);
    expect((await a.list()).map((record) => record.content).sort()).toEqual(seen);
  });

  it("does not write back operation content another instance redacted", async () => {
    const filePath = await scratchFile();
    const reader = fileStore(filePath);
    const record = await reader.put(fact("erase this sentence"));
    const eraser = fileStore(filePath);
    await eraser.delete(record.id, { redactContent: true });
    expect(await eraser.redactMemoryOperations(record.id)).toBe(1);
    await reader.put(fact("unrelated later write"));
    expect(await readFile(filePath, "utf8")).not.toContain("erase this sentence");
    expect(await reader.list()).toHaveLength(1);
  });

  it("reads as empty once another process removes the file, and the next write starts a new document", async () => {
    const filePath = await scratchFile();
    const reader = fileStore(filePath);
    await reader.put(fact("before the file was removed"));
    await rm(filePath);
    expect(await reader.list()).toEqual([]);
    await reader.put(fact("after the file was removed"));
    const reopened = fileStore(filePath);
    expect((await reopened.list()).map((record) => record.content)).toEqual(["after the file was removed"]);
  });

  it("honours the other writer's delete", async () => {
    const filePath = await scratchFile();
    const a = fileStore(filePath);
    const b = fileStore(filePath);
    const record = await a.put(fact("to be forgotten"));
    expect(await b.list()).toHaveLength(1);
    await b.delete(record.id);
    expect(await a.list()).toEqual([]);
  });
});
