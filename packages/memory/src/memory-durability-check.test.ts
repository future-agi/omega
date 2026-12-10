import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";

/**
 * `isDurable` is the only thing standing between a caller and a false "saved".
 *
 * It shipped answering `false` for every record on disk: it handed the raw file string to
 * `readMemoryDocument`, whose parameter is `unknown` — so it type-checked, threw at runtime, and a
 * blanket `catch` reported the throw as "not durable". Every `remember` in the shipped chat told the
 * user their fact was lost while it sat on disk. A grep for `isDurable` across every `.test.` file
 * returned nothing, which is the whole explanation for how it got out.
 *
 * These tests assert the answer in both directions against real bytes, never against the store's own
 * cache — a durability check that consults the map `put()` just wrote cannot fail, which is the
 * defect this method was originally written to close.
 */
describe("FileMemoryStore.isDurable", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "omega-durable-"));
    file = join(dir, "memory.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("says TRUE for a record that is on disk, which is the case that was inverted", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const stored = await store.put({ scope: "workspace", workspaceId: "ws", content: "the fact", tags: ["policy"], importance: 0.5 });

    await expect(store.isDurable(stored.id)).resolves.toBe(true);

    // Prove the answer came from the bytes and not from the in-memory map: a FRESH store over the
    // same path, sharing no cache, must agree.
    await expect(new FileMemoryStore(file, { encryption: false }).isDurable(stored.id)).resolves.toBe(true);
    expect(await readFile(file, "utf8")).toContain(stored.id);
  });

  it("says FALSE for an id that was never written", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    await store.put({ scope: "workspace", workspaceId: "ws", content: "the fact", tags: ["policy"], importance: 0.5 });

    await expect(store.isDurable("mem_00000000-0000-0000-0000-000000000000")).resolves.toBe(false);
  });

  it("says FALSE when the document is absent or will not parse, since neither is durable", async () => {
    await expect(new FileMemoryStore(join(dir, "absent.json")).isDurable("mem_x")).resolves.toBe(false);

    // The exact shape a torn write leaves behind, and the one the original defect produced: a
    // resolved `put`, a durability check saying true, and 0 bytes on disk.
    await writeFile(file, "", "utf8");
    await expect(new FileMemoryStore(file, { encryption: false }).isDurable("mem_x")).resolves.toBe(false);

    await writeFile(file, '{"records":[', "utf8");
    await expect(new FileMemoryStore(file, { encryption: false }).isDurable("mem_x")).resolves.toBe(false);
  });

  it("does NOT report a programming error as a clean 'not durable'", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const stored = await store.put({ scope: "workspace", workspaceId: "ws", content: "the fact", tags: ["policy"], importance: 0.5 });

    // A blanket catch is what made the original bug silent for every caller: it cannot distinguish a
    // document this store should not trust from a fault in the store itself. Anything that is not a
    // missing file or a parse failure must reach the caller.
    const boom = new Error("permission denied");
    (boom as NodeJS.ErrnoException).code = "EACCES";
    const failing = new FileMemoryStore(file, { encryption: false });
    (failing as unknown as { filePath: string }).filePath = dir; // reading a directory yields EISDIR

    await expect(failing.isDurable(stored.id)).rejects.toThrow();
  });
});

/**
 * `snapshot restore` is the operator's last resort. It called `load()` before replacing anything, and
 * `load()` rethrows everything that is not a missing file — so restoring OVER a torn document, the
 * only reason anyone runs it, died with `Unexpected end of JSON input` and the CLI named no path.
 */
describe("FileMemoryStore.restoreSnapshot over an unreadable document", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "omega-restore-"));
    file = join(dir, "memory.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("recovers the store and marks the receipt, rather than failing on the file it repairs", async () => {
    const source = new FileMemoryStore(file, { encryption: false });
    const kept = await source.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "TAUGHT POLICY: vendor invoices are net-45",
      tags: ["policy"],
      importance: 0.9
    });
    const bundle = await source.exportSnapshot();

    // The exact shape a torn write leaves behind.
    await writeFile(file, '{"records":[', "utf8");
    await expect(new FileMemoryStore(file, { encryption: false }).list()).rejects.toThrow(/JSON/i);

    const store = new FileMemoryStore(file, { encryption: false });
    const restored = await store.restoreSnapshot(bundle);
    expect(restored.records.some((record) => record.id === kept.id)).toBe(true);

    // The repair must reach disk, and a fresh reader must see it.
    await expect(new FileMemoryStore(file, { encryption: false }).isDurable(kept.id)).resolves.toBe(true);

    const receipt = (await store.listOperations()).find((op) => op.kind === "snapshot.restore");
    expect(receipt?.metadata).toMatchObject({ priorDocumentUnreadable: true });
  });

  it("does not claim a prior document was unreadable on a routine restore", async () => {
    const source = new FileMemoryStore(file, { encryption: false });
    await source.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "TAUGHT POLICY: vendor invoices are net-45",
      tags: ["policy"],
      importance: 0.9
    });
    const bundle = await source.exportSnapshot();

    const store = new FileMemoryStore(file, { encryption: false });
    await store.restoreSnapshot(bundle);
    const receipt = (await store.listOperations()).find((op) => op.kind === "snapshot.restore");
    expect(receipt?.metadata?.priorDocumentUnreadable).toBeUndefined();
  });
});
