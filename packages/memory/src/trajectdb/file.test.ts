import { randomBytes } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreFileRefusedError } from "../store-file-write.js";
import { MemoryFileCipher } from "../stores/memory-file-encryption.js";
import { TrajectDbFile } from "./file.js";
import { filesWith, TEST_KEY } from "./file.test-support.js";

const KEY = { key: TEST_KEY };
const WINDOWS = process.platform === "win32";

let scratch: string;
let folder: string;
let warnings: string[];

beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "omega-trajectdb-"));
  folder = path.join(scratch, "library.tedge");
  warnings = [];
  vi.stubEnv("OMEGA_MEMORY_FILE_KEY", undefined);
  vi.spyOn(process, "emitWarning").mockImplementation((message: string | Error) => {
    warnings.push(String(message));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(scratch, { recursive: true, force: true });
});

const nameOf = (number: number) => String(number).padStart(12, "0");
const inFolder = (number: number) => path.join(folder, nameOf(number));
const files = async () => (await readdir(folder)).sort();
const read = async (key = KEY) => Object.fromEntries((await TrajectDbFile.open(folder, key)).rows);
const sizeOfFolder = async () =>
  (await Promise.all((await files()).map((name) => stat(path.join(folder, name))))).reduce(
    (sum, { size }) => sum + size,
    0,
  );
const flip = async (target: string, at: number) => {
  const bytes = await readFile(target);
  bytes[at < 0 ? bytes.length + at : at]! ^= 0x01;
  await writeFile(target, bytes);
};

/** A memory with the full file 1 and the change files 2, 3 and 4. */
async function withThreeChanges(): Promise<TrajectDbFile> {
  const memory = await TrajectDbFile.open(folder, KEY);
  for (const id of ["first", "a", "b", "c"]) await memory.put([[id, `text of ${id}`]]);
  return memory;
}
const ALL = { first: "text of first", a: "text of a", b: "text of b", c: "text of c" };
const { b: _b, ...WITHOUT_B } = ALL;

describe("a memory in TrajectDB files", () => {
  it("keeps what was saved, for another process and after a close", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    expect([...memory.rows]).toEqual([]);
    expect(await readdir(scratch)).toEqual([]); // opening makes nothing
    await memory.put([
      ["a", "one"],
      ["b", "zwei 漢字 \u0000 🧠"],
    ]);
    await memory.put([["a", "changed"]]);
    expect(await files()).toEqual([nameOf(1), nameOf(2)]);
    expect(await readdir(scratch)).toEqual(["library.tedge"]);
    const saved = { a: "changed", b: "zwei 漢字 \u0000 🧠" };
    expect(Object.fromEntries(memory.rows)).toEqual(saved);
    expect(await read()).toEqual(saved);
    await memory.close();
    await expect(memory.put([["c", "late"]])).rejects.toThrow("closed");
    expect(await read()).toEqual(saved);
    expect(warnings).toEqual([]);
  });

  it("starts in a folder that is there and empty, and starts again when the folder was removed", async () => {
    await mkdir(folder, { mode: 0o700 });
    const memory = await TrajectDbFile.open(folder);
    await memory.put([["a", "one"]]);
    await rm(folder, { recursive: true });
    await memory.refresh();
    expect([...memory.rows]).toEqual([]);
    await memory.put([["b", "two"]]);
    expect(await read({} as never)).toEqual({ b: "two" });
    await rm(folder, { recursive: true });
    await memory.erase(["b"]);
    expect([...memory.rows]).toEqual([]);
  });

  // The memory that is open has 4 files. A new one has the same numbers.
  it.each([1, 3, 4, 5])(
    "goes on with a new memory of %s files in the folder's place, and loses none of it",
    async (saves) => {
      const memory = await withThreeChanges();
      await rename(folder, `${folder}.away`);
      const other = await TrajectDbFile.open(folder, KEY);
      const saved: Record<string, string> = {};
      for (let n = 0; n < saves; n += 1) {
        await other.put([[`new ${n}`, "confirmed"]]);
        saved[`new ${n}`] = "confirmed";
      }
      await memory.refresh();
      expect(Object.fromEntries(memory.rows)).toEqual(saved);
      await memory.put([["next", "text"]]);
      await memory.erase(["a"]);
      expect(await read()).toEqual({ ...saved, next: "text" });
    },
  );

  it("goes on with a backup in the folder's place, and does not bring back what is not in it", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    await memory.put([["first", "text"]]);
    await memory.put([["a", "text"]]);
    await cp(folder, `${folder}.backup`, { recursive: true });
    await memory.put([["later", "not in the backup"]]);
    await rm(folder, { recursive: true });
    await rename(`${folder}.backup`, folder);
    await (await TrajectDbFile.open(folder, KEY)).put([["new", "confirmed"]]); // file 3, as "later" was
    await memory.erase(["a"]);
    expect(await read()).toEqual({ first: "text", new: "confirmed" });
  });

  it("saves in a new folder, or has nothing to remove, when the folder is removed while it waits for its turn", async () => {
    const memory = await withThreeChanges();
    const waiting = async (call: () => Promise<void>) => {
      await writeFile(`${folder}.lock`, "of another process");
      const called = call();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await rm(folder, { recursive: true });
      await rm(`${folder}.lock`);
      await called;
    };
    await waiting(() => memory.put([["next", "text"]]));
    expect(await read()).toEqual({ next: "text" });
    await waiting(() => memory.erase(["next"]));
    expect(await readdir(scratch)).toEqual([]);
    expect([...memory.rows]).toEqual([]);
  });

  it("says what to do, or removes in the new memory, when the folder is replaced during a save or a removal", async () => {
    const memory = await withThreeChanges();
    const inside = memory as unknown as { commit: (...input: unknown[]) => Promise<unknown> };
    const commit = inside.commit.bind(memory);
    const next = path.join(scratch, "next.tedge");
    const replaceDuringCommit = async () => {
      await (await TrajectDbFile.open(next, KEY)).put(Object.entries(ALL));
      vi.spyOn(inside, "commit").mockImplementationOnce(async (...input) => {
        await rm(folder, { recursive: true });
        // Without the folder this fails; before anybody looks again, the next one is there.
        return commit(...input).finally(() => rename(next, folder));
      });
    };
    await replaceDuringCommit();
    await expect(memory.put([["next", "text"]])).rejects.toMatchObject({
      code: "TRAJECTDB_SAVE_NOT_CERTAIN",
      message: expect.stringMatching(/folder was replaced, .*Read the memory before/),
    });
    expect(await read()).toEqual(ALL);
    await replaceDuringCommit();
    await memory.erase(["b"]);
    expect(await read()).toEqual(WITHOUT_B);
  });

  it("does not write the next change into a folder that was emptied during a save", async () => {
    const memory = await withThreeChanges();
    const inside = memory as unknown as { commit: (...input: unknown[]) => Promise<unknown> };
    const commit = inside.commit.bind(memory);
    vi.spyOn(inside, "commit").mockImplementationOnce(async (...input) => {
      for (const name of await files()) await rm(path.join(folder, name));
      return commit(...input);
    });
    const saving = memory.put([["next", "text"]]);
    await expect(saving).rejects.toMatchObject({ code: "TRAJECTDB_SAVE_NOT_CERTAIN" });
    expect(await files()).toEqual([]);
    await memory.put([["next", "text"]]);
    expect(await read()).toEqual({ next: "text" });
  });

  it("looks for the key file again when it was removed together with the folder", async () => {
    const memory = await TrajectDbFile.open(folder);
    const removeBoth = async () => {
      await rm(folder, { recursive: true });
      await rm(`${folder}.key`);
    };
    await memory.put([["a", "one"]]);
    await removeBoth();
    await memory.put([["b", "two"]]);
    expect(await read({} as never)).toEqual({ b: "two" });
    await removeBoth();
    await (await TrajectDbFile.open(folder)).put([["c", "three"]]);
    await memory.put([["d", "four"]]);
    expect(await read({} as never)).toEqual({ c: "three", d: "four" });
  });

  describe("after it refused another memory whose key file was not there", () => {
    let memory: TrajectDbFile;
    let other: string;
    const removeBoth = async () => {
      await rm(folder, { recursive: true });
      await rm(`${folder}.key`);
    };
    const saveAndRead = async () => {
      await memory.put([["new", "one"]]);
      return read({} as never);
    };

    beforeEach(async () => {
      other = path.join(scratch, "other.tedge");
      await (await TrajectDbFile.open(other)).put([["other", "text"]]);
      memory = await TrajectDbFile.open(folder);
      await memory.put([["own", "text"]]);
      await rm(folder, { recursive: true });
      await cp(other, folder, { recursive: true });
      await expect(memory.refresh()).rejects.toMatchObject({ code: "key_mismatch" });
    });

    it("reads it once its key file is there", async () => {
      await cp(`${other}.key`, `${folder}.key`);
      await memory.refresh();
      expect(Object.fromEntries(memory.rows)).toEqual({ other: "text" });
      expect(await saveAndRead()).toEqual({ other: "text", new: "one" });
    });

    it("saves with the key file that is there when that memory was moved away", async () => {
      await cp(`${other}.key`, `${folder}.key`);
      await rename(folder, `${folder}.away`);
      expect(await saveAndRead()).toEqual({ new: "one" });
    });

    it("makes a new key file when both were removed", async () => {
      await removeBoth();
      expect(await saveAndRead()).toEqual({ new: "one" });
    });

    it("makes a new key file when both were removed after damage, too", async () => {
      await removeBoth();
      await saveAndRead();
      await (await TrajectDbFile.open(folder)).erase([]);
      await flip(inFolder(2), -1);
      await expect(memory.refresh()).rejects.toMatchObject({ code: "sealed_damaged" });
      await removeBoth();
      expect(await saveAndRead()).toEqual({ new: "one" });
    });
  });

  describe("with a file of another memory copied in", () => {
    let memory: TrajectDbFile;
    let ownKey: Buffer;
    beforeEach(async () => {
      const other = path.join(scratch, "other.tedge");
      const newer = await TrajectDbFile.open(other);
      await newer.put([["other", "text"]]);
      await newer.erase([]);
      memory = await TrajectDbFile.open(folder);
      await memory.put([["own", "text"]]);
      ownKey = await readFile(`${folder}.key`);
      await cp(path.join(other, nameOf(2)), inFolder(2));
      await expect(memory.refresh()).rejects.toMatchObject({ code: "key_mismatch" });
      await cp(`${other}.key`, `${folder}.key`);
    });

    it("reads it once its key file is there", async () => {
      await memory.refresh();
      expect(Object.fromEntries(memory.rows)).toEqual({ other: "text" });
    });

    it("keeps its own key for its own files when that file is taken out again", async () => {
      await writeFile(`${folder}.key`, randomBytes(32).toString("base64")); // the right one for neither
      await expect(memory.refresh()).rejects.toMatchObject({ code: "key_mismatch" });
      await rename(inFolder(2), path.join(scratch, "taken out"));
      await memory.put([["next", "text"]]);
      await writeFile(`${folder}.key`, ownKey);
      expect(await read({} as never)).toEqual({ own: "text", next: "text" });
    });
  });

  it.each(["program", "environment"])(
    "keeps the key it was given by the %s when the folder was removed",
    async (from) => {
      const key = Buffer.from(TEST_KEY);
      if (from === "environment") vi.stubEnv("OMEGA_MEMORY_FILE_KEY", key.toString("base64"));
      const memory = await TrajectDbFile.open(folder, from === "program" ? { key } : {});
      await memory.put([["a", "one"]]);
      key.fill(0); // a program may do this with a key that it does not need any more
      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", undefined);
      await rm(folder, { recursive: true });
      await memory.put([["b", "two"]]);
      expect(await read()).toEqual({ b: "two" });
      expect(await readdir(scratch)).toEqual(["library.tedge"]);
    },
  );

  it("holds the saves of several that write at the same time, and each sees the others' after a refresh", async () => {
    const all = await Promise.all([0, 1, 2, 3].map(() => TrajectDbFile.open(folder, KEY)));
    await Promise.all(
      all.map(async (memory, who) => {
        for (let n = 0; n < 12; n += 1) await memory.put([[`${who}-${n}`, `text ${n}`]]);
        await memory.erase([`${who}-0`]);
      }),
    );
    const expected = [0, 1, 2, 3].flatMap((who) =>
      Array.from({ length: 11 }, (_, n) => `${who}-${n + 1}`),
    );
    for (const memory of all) {
      await memory.refresh();
      expect([...memory.rows.keys()].sort()).toEqual([...expected].sort());
    }
    expect(warnings).toEqual([]);
  }, 60_000);

  it("makes the rows of a save from those that are there when it is its turn, also when others save at the same time", async () => {
    const all = await Promise.all([0, 1, 2].map(() => TrajectDbFile.open(folder, KEY)));
    const more = (saved: ReadonlyMap<string, string>) =>
      [["count", String(Number(saved.get("count") ?? 0) + 1)]] as const;
    await Promise.all(
      all.map(async (memory) => {
        for (let n = 0; n < 15; n += 1) await memory.put(more);
      }),
    );
    expect(await read()).toEqual({ count: "45" });
    const [memory, other] = all as [TrajectDbFile, TrajectDbFile];
    await other.put([["last", "unknown to the first"]]);
    await memory.erase((saved) => saved.keys());
    expect(await read()).toEqual({});
    const files = await readdir(folder);
    await memory.put(() => []);
    expect(await readdir(folder)).toEqual(files);
    await rm(folder, { recursive: true });
    await memory.put(() => []);
    expect(await readdir(scratch)).toEqual([]);
  }, 60_000);

  it("stays small when the same rows are saved again and again", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    let [most, last] = [0, ""];
    for (let n = 0; n < 220; n += 1) {
      last = randomBytes(30_000).toString("hex");
      await memory.put([["one", last]]);
      if (n % 10 === 0) most = Math.max(most, await sizeOfFolder());
    }
    expect(most).toBeGreaterThan(2_000_000);
    expect(most).toBeLessThan(4_400_000); // 220 saves are 13 MB
    expect(await read()).toEqual({ one: last });
  }, 60_000);

  it("writes a new full file after 1,000 change files", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    for (let n = 0; n < 1_003; n += 1) await memory.put([[`row ${n % 10}`, `text ${n}`]]);
    expect(await files()).toEqual([nameOf(1_002), nameOf(1_003)]);
    const last = Array.from({ length: 10 }, (_, n) => [
      `row ${n}`,
      `text ${n < 3 ? 1_000 + n : 990 + n}`,
    ]);
    expect(await read()).toEqual(Object.fromEntries(last));
  }, 240_000);

  it("saves many rows at once in one full file", async () => {
    const memory = await withThreeChanges();
    const many = Array.from(
      { length: 3_000 },
      (_, n) => [`row ${n}`, `${n} ${"x".repeat(2_000)}`] as const,
    );
    await memory.put(many);
    expect(await files()).toEqual([nameOf(5)]);
    expect(await read()).toEqual({ ...ALL, ...Object.fromEntries(many) });
  });

  it("counts what a save takes on disk, not its characters, for the size of a change file", async () => {
    const memory = await withThreeChanges();
    await memory.put([["a", "\u0001".repeat(400_000)]]); // 2.4 MB as JSON
    expect(await files()).toEqual([nameOf(5)]);
    await memory.put([["a", "\u0001".repeat(300_000)]]); // 1.8 MB
    expect(await files()).toEqual([nameOf(5), nameOf(6)]);
    expect((await read()).a).toBe("\u0001".repeat(300_000));
  });

  it("does not hold up the process while it saves, removes or reads many rows", async () => {
    const rows = Array.from(
      { length: 20_000 },
      (_, n) => [`row ${n}`, randomBytes(350).toString("hex")] as const,
    );
    const memory = await TrajectDbFile.open(folder, KEY);
    const longestPause = async (work: () => Promise<unknown>) => {
      let [longest, last] = [0, performance.now()];
      const timer = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 2);
      await work();
      clearInterval(timer);
      return Math.max(longest, performance.now() - last);
    };
    // The shortest of some tries: another program can take the processor for a moment, but not in each of them.
    const pauses: number[] = [];
    for (let n = 0; n < 4; n += 1)
      pauses.push(
        await longestPause(async () => {
          await memory.put(rows);
          await memory.erase([`row ${n}`]);
          await TrajectDbFile.open(folder, KEY);
        }),
      );
    expect(Math.min(...pauses)).toBeLessThan(50);
  }, 60_000);

  it("refuses rows it could not give back as they were, and changes nothing", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    await expect(memory.put([["", "no id"]])).rejects.toThrow(TypeError);
    await expect(memory.put([["a", "\ud800"]])).rejects.toThrow("whole Unicode text");
    await expect(memory.put([["a", 1 as never]])).rejects.toThrow(TypeError);
    expect(await readdir(scratch)).toEqual([]);
  });

  it("refuses a save that there is no room for, and still reads and removes", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    const text = "\u0001".repeat(10_000_000); // the engine hands it back as JSON, six times as long
    await memory.put([
      ["a", text],
      ["b", text],
    ]);
    await expect(memory.put([["c", text]])).rejects.toMatchObject({
      code: "TRAJECTDB_FILE_FULL",
      message: expect.stringMatching(/Everything saved before is still there\. .*Postgres/),
    });
    await expect(memory.put([["c", text]])).rejects.toMatchObject({ code: "TRAJECTDB_FILE_FULL" });
    expect([...memory.rows.keys()]).toEqual(["a", "b"]);
    // Each is said once, for programs that do not show the error.
    expect(warnings).toEqual([
      expect.stringMatching(/^The memory library\.tedge has reached 80% of .* Postgres\.$/),
      expect.stringMatching(
        /^The memory library\.tedge is full .* not saved in it\. .* Postgres\.$/,
      ),
    ]);
    await memory.erase(["a"], [["c", "short"]]);
    expect(Object.keys(await read()).sort()).toEqual(["b", "c"]);
    await memory.put([["a", text]]);
    expect(warnings).toHaveLength(3);
  }, 60_000);

  it("does not read a memory that the process has not enough memory for, and changes nothing", async () => {
    const memory = await withThreeChanges();
    await memory.erase([]);
    const limit = vi.spyOn(process, "constrainedMemory");
    limit.mockReturnValue(process.memoryUsage.rss() / 2);
    await expect(TrajectDbFile.open(folder, KEY)).rejects.toMatchObject({
      code: "TRAJECTDB_UNAVAILABLE",
      message: expect.stringMatching(
        /needs about \d+ MB .* may use \d+ MB\. The memory was not read/,
      ),
    });
    await memory.put([["d", "next"]]); // this one has read it already
    limit.mockReturnValue(0); // there is no limit
    expect(await read()).toEqual({ ...ALL, d: "next" });
  });
});

describe("what the files show", () => {
  it("shows no text and no id, and only the owner can read them", async () => {
    await withThreeChanges();
    for (const name of await files()) {
      const bytes = await readFile(path.join(folder, name));
      for (const text of ["text of", "first", "TREDGE"]) expect(bytes.includes(text)).toBe(false);
      if (!WINDOWS) expect((await stat(path.join(folder, name))).mode & 0o777).toBe(0o600);
    }
    if (!WINDOWS) expect((await stat(folder)).mode & 0o777).toBe(0o700);
  });

  it("makes a key file of mode 0600 beside the folder when no key is configured", async () => {
    const memory = await TrajectDbFile.open(folder);
    await memory.put([["a", "one"]]);
    expect((await readdir(scratch)).sort()).toEqual(["library.tedge", "library.tedge.key"]);
    if (!WINDOWS) expect((await stat(`${folder}.key`)).mode & 0o777).toBe(0o600);
    expect(await read({} as never)).toEqual({ a: "one" });
  });

  it("makes the key file that is configured, also when the folder is there already", async () => {
    await mkdir(folder, { mode: 0o700 });
    const named = { keyFile: path.join(scratch, "keys", "own.key") };
    await (await TrajectDbFile.open(folder, named)).put([["a", "one"]]);
    expect((await readdir(scratch)).sort()).toEqual(["keys", "library.tedge"]);
    if (!WINDOWS) expect((await stat(named.keyFile)).mode & 0o777).toBe(0o600);
    expect(await read(named as never)).toEqual({ a: "one" });
  });

  it("makes its first key, and names a missing one, also when the look for a key refuses the folder", async () => {
    const look = MemoryFileCipher.prototype.readyKey;
    vi.spyOn(MemoryFileCipher.prototype, "readyKey").mockImplementation(async function (
      this: MemoryFileCipher,
      create,
    ) {
      const isThere = (await readdir(scratch)).includes("library.tedge.key");
      if (!create && !isThere) throw new StoreFileRefusedError("target_is_not_a_file", "read");
      return look.call(this, create);
    });
    await (await TrajectDbFile.open(folder)).put([["a", "one"]]);
    expect(await read({} as never)).toEqual({ a: "one" });
    await rm(`${folder}.key`);
    await expect(TrajectDbFile.open(folder)).rejects.toMatchObject({ code: "key_missing" });
    expect(await readdir(scratch)).toEqual(["library.tedge"]);
  });

  it.skipIf(WINDOWS)("saves nothing when a link is in the place of the key file", async () => {
    const target = path.join(scratch, "elsewhere.key");
    await symlink(target, `${folder}.key`);
    const memory = await TrajectDbFile.open(folder);
    await expect(memory.put([["a", "one"]])).rejects.toMatchObject({
      code: "MEM_STORE_FILE_REFUSED",
    });
    expect((await readdir(scratch)).sort()).toEqual(["library.tedge", "library.tedge.key"]);
    expect(await files()).toEqual([]);
  });

  it("reads and changes nothing with another key or without the key, and makes no new key", async () => {
    const memory = await TrajectDbFile.open(folder);
    await memory.put([["a", "one"]]);
    await memory.put([["b", "two"]]);
    const before = [await readFile(inFolder(1)), await readFile(inFolder(2))];
    const other = { key: Buffer.alloc(32, 9) };
    await expect(TrajectDbFile.open(folder, other)).rejects.toMatchObject({ code: "key_mismatch" });
    await rm(`${folder}.key`);
    await expect(TrajectDbFile.open(folder)).rejects.toMatchObject({
      code: "key_missing",
      message: expect.stringMatching(
        /not changed\. Put the key file back in its place, or set OMEGA_/,
      ),
    });
    // The variable is not read when the program names the file.
    const named = TrajectDbFile.open(folder, { keyFile: path.join(scratch, "own.key") });
    await expect(named).rejects.toThrow(/Put the key file back in its place\.$/);
    expect(await readdir(scratch)).toEqual(["library.tedge"]);
    expect([await readFile(inFolder(1)), await readFile(inFolder(2))]).toEqual(before);
    expect(await files()).toHaveLength(2);
  });

  it.skipIf(WINDOWS)("follows no link in place of the folder or of a file", async () => {
    await withThreeChanges();
    const elsewhere = path.join(scratch, "elsewhere");
    await rename(inFolder(4), elsewhere);
    await symlink(elsewhere, inFolder(4));
    await expect(TrajectDbFile.open(folder, KEY)).rejects.toMatchObject({
      code: "MEM_STORE_FILE_REFUSED",
    });
    const linked = path.join(scratch, "linked.tedge");
    await symlink(folder, linked);
    await expect(TrajectDbFile.open(linked, KEY)).rejects.toMatchObject({
      code: "MEM_STORE_FILE_REFUSED",
    });
  });
});

describe("a removal", () => {
  it("leaves one file, without the removed row and without the earlier text of another", async () => {
    const memory = await withThreeChanges();
    await memory.put([["a", "a new text"]]);
    expect(await filesWith(folder, "text of b")).toEqual([nameOf(3)]); // the search finds it while it is there
    expect(await filesWith(folder, "text of a")).toEqual([nameOf(2)]);
    await memory.erase(["b", "not there"], [["d", "saved with the removal"]]);
    expect(await files()).toEqual([nameOf(6)]);
    for (const text of ["text of b", "text of a"])
      expect(await filesWith(folder, text)).toEqual([]);
    expect(await read()).toEqual({
      first: ALL.first,
      a: "a new text",
      c: ALL.c,
      d: "saved with the removal",
    });
  });

  it("removes what other processes left: temporary files, damaged files and files behind the full one", async () => {
    const memory = await withThreeChanges();
    const copy = await readFile(inFolder(3));
    const id = "0123456789abcdef";
    for (const name of [`${process.pid}.${id}.tmp`, `999999.${id}.tmp`, `damaged-${nameOf(3)}`])
      await writeFile(path.join(folder, name), copy);
    expect(await filesWith(folder, "text of b")).toHaveLength(4);
    expect(memory.hasRemains()).toBe(true);
    await memory.erase(["b"]);
    expect(await files()).toEqual([nameOf(5)]);
    expect(memory.hasRemains()).toBe(false);
    await writeFile(inFolder(3), copy); // for example of a process that was killed while it removed the files
    expect(memory.hasRemains()).toBe(true);
    expect(await read()).toEqual(WITHOUT_B);
    await memory.erase([]);
    expect(await files()).toEqual([nameOf(6)]);
    expect(await filesWith(folder, "text of b")).toEqual([]);
  });

  it("leaves a file alone that Omega did not write", async () => {
    const memory = await withThreeChanges();
    const own = ["12.draft.tmp", "damaged-000000000003.txt", "damaged-list", "plan.tmp"];
    for (const name of own) await writeFile(path.join(folder, name), "of a person");
    await memory.put([["big", "x".repeat(3_000_000)]]);
    await memory.erase(["b"]);
    expect(memory.damagedFiles()).toEqual([]);
    expect(await files()).toEqual([nameOf(6), ...own]);
  });

  it("is not reported as done while a file cannot be removed; a save is", async () => {
    const memory = await withThreeChanges();
    const stuck = path.join(folder, `1.${"0".repeat(16)}.tmp`);
    await mkdir(stuck); // removing a file does not remove a folder, on any system
    await expect(memory.erase(["b"])).rejects.toThrow();
    await memory.put([["big", "x".repeat(3_000_000)]]); // a new full file, which removes others too
    await rm(stuck, { recursive: true });
    await memory.erase(["b", "big"]);
    expect(await files()).toHaveLength(1);
    expect(await filesWith(folder, "text of b")).toEqual([]);
    expect(await read()).toEqual(WITHOUT_B);
  });

  it("does nothing in a memory that has nothing", async () => {
    await (await TrajectDbFile.open(folder, KEY)).erase(["a"]);
    expect(await readdir(scratch)).toEqual([]);
  });
});

describe("damage", () => {
  const changed = async (what: (target: string) => Promise<void>, how: RegExp, kept: string[]) => {
    await withThreeChanges();
    await what(inFolder(3));
    expect(await read()).toEqual(WITHOUT_B);
    expect(warnings).toEqual([expect.stringMatching(how)]);
    const memory = await TrajectDbFile.open(folder, KEY);
    expect(memory.damagedFiles()).toEqual([nameOf(3)]);
    await memory.put([["d", "next"]]);
    expect(await files()).toEqual([nameOf(5), ...kept]);
    expect(memory.damagedFiles()).toEqual(kept);
    expect(await read()).toEqual({ ...WITHOUT_B, d: "next" });
    await memory.erase([]);
    expect(await files()).toEqual([nameOf(6)]);
  };

  it.each([0, 14, 20, 30, 45, -1])(
    "in byte %s of a change file: the others are used and it is kept",
    (at) =>
      changed(
        (target) => flip(target, at),
        /File 000000000003 of the memory library.tedge could not be read/,
        [`damaged-${nameOf(3)}`],
      ),
  );

  it("a change file that was cut off is damage too", () =>
    changed(
      async (target) => writeFile(target, (await readFile(target)).subarray(0, -7)),
      /could not be read/,
      [`damaged-${nameOf(3)}`],
    ));

  it("a change file that is missing is named", () =>
    changed(
      (target) => rm(target),
      /File 000000000003 of the memory library.tedge is missing/,
      [],
    ));

  it("found by a process that has the memory open, it gives the same rows as to one that opens it", async () => {
    const memory = await withThreeChanges();
    const other = await TrajectDbFile.open(folder, KEY);
    await memory.put([["a", "changed"]]);
    await memory.put([["d", "next"]]);
    await flip(inFolder(5), -1);
    await other.refresh();
    expect(Object.fromEntries(other.rows)).toEqual({ ...ALL, d: "next" });
    expect(await read()).toEqual({ ...ALL, d: "next" });
  });

  it("is named again when another memory in the folder's place has it in the file with that number", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    for (let n = 0; n < 2; n += 1) {
      await rm(folder, { recursive: true, force: true });
      await withThreeChanges();
      await flip(inFolder(3), -1);
      await memory.refresh();
      expect(Object.fromEntries(memory.rows)).toEqual(WITHOUT_B);
    }
    expect(warnings).toHaveLength(2);
  });

  it("is not reported for a full file that went away because a newer one took its place", async () => {
    const memory = await TrajectDbFile.open(folder, KEY);
    await (await withThreeChanges()).erase([]);
    const inside = memory as unknown as { numbers: () => number[] };
    vi.spyOn(inside, "numbers").mockReturnValueOnce([1, 2, 3, 4]); // a look just before the removal
    await memory.refresh();
    expect(Object.fromEntries(memory.rows)).toEqual(ALL);
  });

  it("of the full file: nothing is read and nothing is changed", async () => {
    const memory = await withThreeChanges();
    await memory.erase([]);
    await memory.put([["d", "next"]]);
    const whole = await readFile(inFolder(5));
    for (const at of [0, 10, 14, 26, 40, 54, 80, -1]) {
      await flip(inFolder(5), at);
      const damaged = await readFile(inFolder(5));
      const opening = TrajectDbFile.open(folder, KEY);
      await expect(opening).rejects.toMatchObject({
        name: "MemoryFileKeyError",
        code: "sealed_damaged",
      });
      expect(await readFile(inFolder(5))).toEqual(damaged);
      await writeFile(inFolder(5), whole);
    }
    await flip(inFolder(5), 20); // the id of the key
    await expect(TrajectDbFile.open(folder, KEY)).rejects.toMatchObject({ code: "key_mismatch" });
    await writeFile(inFolder(5), whole.subarray(0, 60));
    await expect(TrajectDbFile.open(folder, KEY)).rejects.toMatchObject({ code: "sealed_damaged" });
    await rm(inFolder(5));
    await expect(TrajectDbFile.open(folder, KEY)).rejects.toMatchObject({ code: "sealed_damaged" });
    expect(await files()).toEqual([nameOf(6)]);
  });
});

describe("another process", () => {
  it("that ended while it held the lock: the next save takes the lock over", async () => {
    const memory = await withThreeChanges();
    await writeFile(`${folder}.lock`, "omega-memory-lock/v1 pid=1 at=1 nonce=00");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${folder}.lock`, old, old);
    await memory.put([["d", "next"]]);
    expect(await readdir(scratch)).toEqual(["library.tedge"]);
    expect(await read()).toEqual({ ...ALL, d: "next" });
  });
});
