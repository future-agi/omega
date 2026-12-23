import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { eraseMemoryRecords, FileMemoryStore, InMemoryMemoryStore } from "./memory.js";

const dirs: string[] = [];
afterAll(
  async () =>
    void (await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))),
);
async function folder(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-erase-records-")));
  dirs.push(dir);
  return dir;
}
const TEXT = "quokka-text";
const record = (content: string) => ({
  scope: "workspace" as const,
  workspaceId: "w",
  content,
  tags: [] as string[],
  importance: 0.5,
});
const OPTIONS = { embedder: null, selector: null } as const;

/** Four records with the text and one without, two links, in a file. */
async function seeded(file: string) {
  const store = new FileMemoryStore(file, OPTIONS as never),
    ids: string[] = [];
  for (let index = 0; index < 4; index += 1)
    ids.push((await store.put(record(`${TEXT} ${index}`))).id);
  const kept = await store.put(record("a fact that stays"));
  await store.createLink({
    sourceId: ids[0]!,
    targetId: kept.id,
    kind: "supports",
    metadata: { note: TEXT },
  } as never);
  await store.createLink({ sourceId: ids[1]!, targetId: ids[2]!, kind: "supports" } as never);
  return { store, ids, kept };
}
async function onDisk(file: string) {
  const store = new FileMemoryStore(file, OPTIONS as never);
  const operations = await store.listOperations();
  return {
    contents: (await store.list()).map(({ content }) => content).sort(),
    links: (await store.listLinks()).length,
    textInLog: JSON.stringify(operations).includes(TEXT),
    operations,
  };
}

describe("eraseMemoryRecords", () => {
  it("erases records, their links and their log text in one write of the file", async () => {
    const file = path.join(await folder(), "memory.json"),
      { store, ids, kept } = await seeded(file);
    const before = await store.exportSnapshot();
    const writes = vi.spyOn(
      FileMemoryStore.prototype as unknown as { flush: () => Promise<void> },
      "flush",
    );
    expect([...(await eraseMemoryRecords(store, [...ids, ids[0]!, "mem_unknown"]))].sort()).toEqual(
      [...ids].sort(),
    );
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockRestore();
    const after = await onDisk(file);
    expect(after).toMatchObject({ contents: ["a fact that stays"], links: 0, textInLog: false });
    expect(
      after.operations
        .filter(({ kind }) => kind === "record.delete")
        .map(({ memoryId }) => memoryId),
    ).toEqual(expect.arrayContaining(ids));
    expect(
      JSON.stringify(after.operations.filter(({ memoryId }) => memoryId === kept.id)),
    ).toContain("a fact that stays");
    await new FileMemoryStore(file, OPTIONS as never)
      .restoreSnapshot(before)
      .catch(() => undefined);
    expect((await onDisk(file)).contents, "an older snapshot does not bring them back").toEqual([
      "a fact that stays",
    ]);
  });

  it("writes nothing when none of the records is there", async () => {
    const { store } = await seeded(path.join(await folder(), "memory.json"));
    const writes = vi.spyOn(
      FileMemoryStore.prototype as unknown as { flush: () => Promise<void> },
      "flush",
    );
    expect(await eraseMemoryRecords(store, ["mem_unknown"])).toEqual([]);
    expect(await eraseMemoryRecords(store, [])).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("erases one at a time in a store that has no such call", async () => {
    const store = new InMemoryMemoryStore(OPTIONS as never),
      saved = [await store.put(record(`${TEXT} 1`)), await store.put(record(`${TEXT} 2`))];
    const stays = await store.put(record("a fact that stays"));
    expect(
      await eraseMemoryRecords(
        store,
        saved.map(({ id }) => id),
      ),
    ).toHaveLength(2);
    expect((await store.list()).map(({ id }) => id)).toEqual([stays.id]);
    expect(JSON.stringify(await store.listOperations())).not.toContain(TEXT);
  });

  it.each([
    ["before the new file is in place", "before", 5, true],
    ["when the new file is in place", "after", 1, false],
  ] as const)(
    "a process killed %s leaves every record or none",
    { timeout: 120_000 },
    async (_name, when, left, textInLog) => {
      const dir = await folder(),
        file = path.join(dir, "memory.json"),
        { ids } = await seeded(file);
      const outfile = path.join(await folder(), "stores-memory.mjs");
      const { buildSync } = createRequire(createRequire(import.meta.url).resolve("vite"))(
        "esbuild",
      ) as typeof import("esbuild");
      buildSync({
        entryPoints: [path.join(process.cwd(), "src", "stores/memory.ts")],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        packages: "external",
      });
      const script = `
      import fs from "node:fs"; import fsp from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";
      const { FileMemoryStore, eraseMemoryRecords } = await import(${JSON.stringify(pathToFileURL(outfile).href)});
      const store = new FileMemoryStore(process.argv[1], ${JSON.stringify(OPTIONS)}); await store.list();
      const kill = () => process.kill(process.pid, "SIGKILL"), isStore = (to) => String(to).endsWith("memory.json");
      const { rename } = fsp, { renameSync } = fs;
      fsp.rename = async (from, to) => { if (!isStore(to)) return rename(from, to); if (${JSON.stringify(when)} === "before") kill(); await rename(from, to); kill(); };
      fs.renameSync = (from, to) => { if (!isStore(to)) return renameSync(from, to); if (${JSON.stringify(when)} === "before") kill(); renameSync(from, to); kill(); };
      syncBuiltinESMExports();
      await eraseMemoryRecords(store, ${JSON.stringify(ids)});
      console.log("not killed");
    `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, file], {
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += String(chunk)));
      child.stderr.on("data", (chunk) => (output += String(chunk)));
      expect(
        await new Promise((resolve) => child.on("exit", (_code, signal) => resolve(signal))),
        output,
      ).toBe("SIGKILL");
      const stopped = await onDisk(file);
      expect(stopped.contents).toHaveLength(left);
      expect(stopped.textInLog).toBe(textInLog);
      await eraseMemoryRecords(new FileMemoryStore(file, OPTIONS as never), ids);
      expect(await onDisk(file)).toMatchObject({
        contents: ["a fact that stays"],
        links: 0,
        textInLog: false,
      });
    },
  );
});
