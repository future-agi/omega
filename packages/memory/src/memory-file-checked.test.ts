import { mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemorySelector } from "./memory-selection.js";
import { CheckedMemoryFile, isSameRecord } from "./stores/memory-file-checked.js";
import { MemoryFileCipher } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";
import type { JsonValue, MemoryRecord } from "./types.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-checked-file-"));
  file = path.join(dir, "memory.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const fact = (content: string) => ({
  kind: "semantic" as const,
  scope: "workspace" as const,
  workspaceId: "w",
  content,
  importance: 0.5,
  tags: [],
});
const query = {
  text: "deploy region notes",
  scopes: ["workspace" as const],
  workspaceId: "w",
  limit: 2,
  retrieval: { answerTimeSelection: true },
};
/** A selector that names every candidate; `meanwhile` runs while its "model" is thinking, after the first look at the file and before the last one. */
function selector(
  meanwhile: () => Promise<void> = async () => {},
): MemorySelector & { readonly seen: string[] } {
  const seen: string[] = [];
  return {
    id: "test",
    seen,
    select: async (request) => {
      const prompt = JSON.stringify(request);
      seen.push(prompt);
      await meanwhile();
      return {
        text: [...new Set(prompt.match(/\bm\d+\b/g) ?? [])].map((id) => `[${id}]`).join(" "),
      };
    },
  };
}
async function seeded(pick: MemorySelector, encryption?: false): Promise<FileMemoryStore> {
  const store = new FileMemoryStore(file, {
    selector: pick,
    ...(encryption === false ? { encryption } : {}),
  });
  for (const region of ["eu-west-3", "us-east-1", "ap-south-1", "af-south-1"])
    await store.put(fact(`The deploy region notes name ${region}.`));
  return store;
}
const contents = async (store: FileMemoryStore) =>
  (await store.search(query)).map((row) => row.record.content);

describe("a search looks at the file each time, and checks a text once", () => {
  it("does not open the text this store wrote itself, however often it is searched", async () => {
    const pick = selector();
    const store = await seeded(pick);
    const opened = vi.spyOn(MemoryFileCipher.prototype, "open");
    for (let i = 0; i < 4; i += 1) expect(await contents(store)).toHaveLength(2);
    expect(pick.seen).toHaveLength(4);
    expect(opened).not.toHaveBeenCalled();
  });

  it("opens a text another store wrote once, and finds what it holds", async () => {
    const store = await seeded(selector());
    await new FileMemoryStore(file).put(fact("The deploy region notes name sa-east-1."));
    const opened = vi.spyOn(MemoryFileCipher.prototype, "open");
    for (let i = 0; i < 3; i += 1)
      expect(await contents(store)).toContain("The deploy region notes name sa-east-1.");
    expect(opened).toHaveBeenCalledTimes(1);
  });

  describe("with 40 records the query does not find", () => {
    const seededWithOthers = async (options = {}): Promise<FileMemoryStore> => {
      const store = new FileMemoryStore(file, { selector: selector(), ...options });
      const others = Array.from({ length: 40 }, (_, at) => `Something else, number ${at}.`);
      for (const content of ["The deploy region notes name eu-west-3.", ...others])
        await store.put(fact(content));
      return store;
    };
    const isOther = (value: unknown): boolean =>
      String((value as { content?: unknown } | null)?.content).startsWith("Something else");
    /** How often `run` turned one of the 40 into text, and how many texts it parsed. */
    const counted = async (run: () => Promise<unknown>) => {
      const [written, parsed] = [vi.spyOn(JSON, "stringify"), vi.spyOn(JSON, "parse")];
      try {
        await run();
        return {
          others: written.mock.calls.filter(([value]) => isOther(value)).length,
          parsed: parsed.mock.calls.length,
        };
      } finally {
        written.mockRestore();
        parsed.mockRestore();
      }
    };

    it("compares only the records it may return", async () => {
      const store = await seededWithOthers();
      expect((await counted(() => contents(store))).others).toBe(0);
    });

    it("compares them all while vectors are held for them", async () => {
      const store = await seededWithOthers({ embedder: { embed: () => [1, 0] } });
      expect((await counted(() => contents(store))).others).toBeGreaterThanOrEqual(40);
    });

    it("takes up what another store wrote without parsing each record again", async () => {
      const store = await seededWithOthers();
      await new FileMemoryStore(file).put(fact("The deploy region notes name sa-east-1."));
      let held: MemoryRecord[] = [];
      const { parsed } = await counted(async () => (held = await store.list()));
      expect(held).toHaveLength(42);
      expect(parsed).toBeLessThan(10);
    });
  });

  it("holds two records for the same when only the order of their fields differs", () => {
    const record = { ...fact("One."), id: "a", createdAt: "2026-01-01T00:00:00.000Z" };
    const turned = Object.fromEntries(Object.entries(record).reverse());
    expect(isSameRecord(record as MemoryRecord, turned as unknown as MemoryRecord)).toBe(true);
    expect(
      isSameRecord(record as MemoryRecord, { ...record, content: "Two." } as MemoryRecord),
    ).toBe(false);
  });

  it("leaves out a record another store deletes while the selector answers", async () => {
    let gone = "";
    const store = await seeded(
      selector(async () => {
        if (gone !== "") await new FileMemoryStore(file).delete(gone);
      }),
    );
    const [first] = await store.search(query);
    gone = first!.record.id;
    expect((await store.search(query)).map((row) => row.record.id)).not.toContain(gone);
  });

  it("does not send a record to the model again once another store deleted it", async () => {
    let sent = 0;
    let refused: unknown;
    const store = await seeded({
      id: "retries",
      select: async (request) => {
        const other = new FileMemoryStore(file);
        const again = () =>
          request.dispatchRetry!(async () => (sent += 1), new AbortController().signal);
        await again();
        for (const record of await other.list())
          if (record.content.includes("eu-west-3")) await other.delete(record.id);
        refused = await again().catch((error: unknown) => error);
        return { text: "" };
      },
    });
    await store.search(query);
    expect(sent).toBe(1);
    expect(String(refused)).toContain("selection_stale");
  });

  it("sees another text of the same size and time", async () => {
    const time = new Date("2026-01-01T00:00:00Z");
    let swap = false;
    const store = await seeded(
      selector(async () => {
        if (!swap) return;
        swap = false;
        const before = await stat(file);
        await writeFile(file, (await readFile(file, "utf8")).replaceAll("eu-west-3", "eu-west-9"));
        await utimes(file, time, time);
        const after = await stat(file);
        expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
      }),
      false,
    );
    await utimes(file, time, time);
    expect(await contents(store)).toContain("The deploy region notes name eu-west-3.");
    swap = true;
    expect(await contents(store)).not.toContain("The deploy region notes name eu-west-3.");
  });

  it("does not return a record a caller changed while the selector answers", async () => {
    let change: MemoryRecord | undefined;
    const store = await seeded(
      selector(async () => {
        if (change !== undefined) (change as { content: string }).content = "Changed.";
      }),
    );
    const [first] = await store.search(query);
    change = first!.record;
    expect(await contents(store)).not.toContain("Changed.");
  });

  it("does not use a record a caller changed in memory", async () => {
    const store = await seeded(selector());
    const [first] = await store.search(query);
    (first!.record as { content: string }).content = "The deploy region notes name nothing.";
    expect(await contents(store)).not.toContain("The deploy region notes name nothing.");
  });

  it("refuses a changed sealed file, a link in its place and a file that is gone", async () => {
    let harm: (() => Promise<void>) | undefined;
    const store = await seeded(
      selector(async () => {
        await harm?.();
      }),
    );
    const kept = await readFile(file, "utf8");
    const envelope = JSON.parse(kept) as { data: string };
    const data = Buffer.from(envelope.data, "base64");
    data[0] = data[0]! ^ 1;
    const harms: (() => Promise<void>)[] = [
      () => writeFile(file, `${JSON.stringify({ ...envelope, data: data.toString("base64") })}\n`),
      async () => {
        await rename(file, `${file}.real`);
        await symlink(`${file}.real`, file);
      },
      () => rm(file),
    ];
    for (const one of harms) {
      harm = one;
      await expect(store.search(query)).rejects.toThrow();
      harm = undefined;
      await rm(file, { force: true });
      await writeFile(file, kept);
      expect(await contents(store)).toHaveLength(2);
    }
  });
  describe("a record nested very deep", () => {
    const nested = (levels: number): JsonValue => {
      let value: JsonValue = 1;
      for (let i = 0; i < levels; i += 1) value = { a: value };
      return value;
    };
    const levelsOf = (value: JsonValue | undefined): number => {
      let levels = 0;
      for (let at = value; typeof at === "object"; at = (at as { a: JsonValue }).a) levels += 1;
      return levels;
    };
    it.each([undefined, false] as const)(
      "is saved, found and read back in full (encryption %s)",
      async (encryption) => {
        const store = await seeded(selector(), encryption);
        const content = "The deploy region notes name me-south-1.";
        await store.put({ ...fact(content), metadata: { deep: nested(2_500) } });
        await store.put(fact("Another one."));
        const other = new FileMemoryStore(file, {
          selector: selector(),
          ...(encryption === false ? { encryption } : {}),
        });
        for (const reader of [store, other]) {
          expect(await contents(reader)).toHaveLength(2);
          const found = (await reader.list()).find((record) => record.content === content);
          expect(levelsOf(found?.metadata?.deep)).toBe(2_500);
        }
      },
    );
    it("at 10,000 levels is saved whole or refused, and nothing else is lost", async () => {
      const store = await seeded(selector());
      const before = await readFile(file, "utf8");
      const deep = { ...fact("Very deep."), metadata: { deep: nested(10_000) } };
      const saved = await store.put(deep).then(
        () => 1,
        () => 0, // how deep a program may go depends on its stack
      );
      if (saved === 0) expect(await readFile(file, "utf8")).toBe(before);
      expect(await contents(store)).toHaveLength(2);
      await store.put(fact("One more."));
      const records = await new FileMemoryStore(file).list();
      expect(records).toHaveLength(5 + saved);
      const found = records.find((record) => record.content === "Very deep.");
      expect(levelsOf(found?.metadata?.deep)).toBe(saved * 10_000);
    });
    it("that cannot be compared stops nothing: its file is checked in full the next time", async () => {
      const store = await seeded(selector());
      const [record] = await store.list();
      const records = new Map([[record!.id, record!]]);
      const held = new CheckedMemoryFile();
      expect(held.written(records, () => [record!])?.size).toBe(1);
      const tooDeep = (): never => {
        throw new RangeError("Maximum call stack size exceeded");
      };
      expect(held.written(records, tooDeep)).toBeUndefined();
      held.holdRead("a", records);
      expect(held.recordsOf("a")).toEqual(records);
      const toJSON = { toJSON: tooDeep };
      held.forget();
      held.holdRead("a", new Map([[record!.id, { ...record!, ...toJSON }]]));
      expect(held.recordsOf("a")).toBeUndefined();
      held.holdRead("a", records);
      Object.assign(record!, toJSON);
      expect(held.recordsOf("a")).toBeUndefined();
    });
  });
});
