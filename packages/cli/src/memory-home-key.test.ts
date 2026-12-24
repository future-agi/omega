/** A memory whose disk gives every file the same rights: its key is copied into the Omega home, but only for a memory this person may use. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatMemoryStore } from "./chat/chat-memory-policy.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { memoryWriteFailureReason, saveFailureReason } from "./chat/save-failure.js";
import { memoryFileHold, openMemoryFile, serveMemory } from "./project-memory-store.js";
import { needsPlaintextMemoryMigration, upgradeChatMemoryFile } from "./user-data-migration.js";
/** Every file can be read by all users, whatever it is created with, as on FAT. */
const disk = vi.hoisted(() => ({ fixedRights: false }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    fstatSync: (...args: Parameters<typeof real.fstatSync>) => {
      const stats = real.fstatSync(...args)!;
      if (disk.fixedRights) stats.mode = Number(stats.mode) | 0o055;
      return stats;
    },
  };
});
const cwd = process.cwd();
let top: string;
let home: string;
let folder: string;
let file: string;
let said: string;
const note = (content: string): Parameters<FileMemoryStore["put"]>[0] => ({
  ...{ kind: "semantic", scope: "workspace", workspaceId: "w", content, importance: 0.7, tags: [] },
});
const contents = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map((record) => record.content);
const homeKeys = (): string[] => {
  const keys = path.join(home, "memory-store-keys");
  return existsSync(keys) ? readdirSync(keys).filter((name) => name.endsWith(".key")) : [];
};
const trust = (workspaceRoot: string): void => {
  recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test" });
};
/** The memory lies on such a disk from now on. */
const onFat = (at = file): void => {
  chmodSync(`${at}.key`, 0o755);
  disk.fixedRights = true;
};
const chatStart = async (named = false): Promise<string[]> => {
  const lines: string[] = [];
  await upgradeChatMemoryFile(file, process.env, (line) => void lines.push(line), named);
  return lines;
};
beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-key-home-"));
  home = path.join(top, "home");
  folder = path.join(top, "project");
  file = path.join(folder, ".omega", "chat-memory.json");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(path.dirname(file), { recursive: true });
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_PROFILE", "OMEGA_MEMORY_FILE_ENCRYPTION", "OMEGA_MEMORY_FILE_KEY"])
    vi.stubEnv(name, undefined);
  process.chdir(folder);
  said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
});
afterEach(() => {
  disk.fixedRights = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(cwd);
  rmSync(top, { recursive: true, force: true });
});
describe.skipIf(process.platform === "win32")("the key of a memory on such a disk", () => {
  it("is copied at the start of a chat, which says once where it is and how to delete the old file", async () => {
    await createChatMemoryStore(file).put(note("a"));
    onFat();
    const [line, ...more] = await chatStart();
    expect(more).toEqual([]);
    expect(line).toContain(path.join(home, "memory-store-keys", homeKeys()[0]!));
    expect(line).toContain("Other users of this computer can still read the old key file.");
    expect(line).toContain("`rm .omega/chat-memory.json.key`");
    expect(await contents(createChatMemoryStore(file))).toEqual(["a"]);
    expect(await chatStart()).toEqual([]);
    rmSync(`${file}.key`);
    expect(memoryFileHold(file)).toBeUndefined();
    expect(await contents(createChatMemoryStore(file))).toEqual(["a"]);
    expect(said).toBe("");
  });
  it("is copied by a command about the memory, which says so on stderr", async () => {
    await createChatMemoryStore(file).put(note("a"));
    onFat();
    expect(await contents(openMemoryFile(file))).toEqual(["a"]);
    expect(await contents(openMemoryFile(file))).toEqual(["a"]);
    expect(said.match(/its key is in/gu)).toHaveLength(1);
    expect(existsSync(`${file}.key`)).toBe(true);
  });
  it("is copied before a server opens the project's own memory", async () => {
    const own = path.join(folder, ".omega", "memory.json");
    await openMemoryFile(own).put(note("a"));
    writeFileSync(`${own}.dream-schedule.json`, "{}");
    onFat(own);
    expect(await serveMemory(folder, undefined)).toEqual({});
    expect(said).toContain("its key is in");
    expect(await contents(new FileMemoryStore(own))).toEqual(["a"]);
  });
  it("is never copied for a memory that came with a folder nobody trusts, also when the person names it", async () => {
    await new FileMemoryStore(file).put(note("a"));
    onFat();
    expect(memoryFileHold(file)).toBe("came-with-project");
    await expect(contents(openMemoryFile(file))).rejects.toMatchObject({ code: "key_invalid" });
    await expect(
      contents(createChatMemoryStore(file, process.env, false, true)),
    ).rejects.toMatchObject({ code: "key_invalid" });
    expect((await chatStart(true)).join("\n")).toContain("OMEGA_MEMORY_FILE_KEY=");
    await expect(contents(createChatMemoryStore(file))).rejects.toThrow("came with the project");
    expect(homeKeys()).toEqual([]);
    trust(folder);
    expect((await chatStart()).join("\n")).toContain("its key is in");
    expect(await contents(createChatMemoryStore(file))).toEqual(["a"]);
  });
  const from = async (): Promise<FileMemoryStore> => {
    const store = new FileMemoryStore(path.join(home, "from.json"));
    await store.put(note("b"));
    return store;
  };
  const changes: [string, (store: FileMemoryStore) => Promise<unknown>][] = [
    [
      "an import",
      async (store) =>
        store.importPortableState({
          ...{ records: await (await from()).list(), blocks: [], links: [], operations: [] },
        }),
    ],
    ["a restore", async (store) => store.restoreSnapshot(await (await from()).exportSnapshot())],
    ["the erase of a block", (store) => store.eraseBlock("none")],
    ["the erase of log entries", (store) => store.redactMemoryOperations("none")],
  ];
  it.each(changes)("is copied before %s that comes first", async (_name, change) => {
    await createChatMemoryStore(file).put(note("a"));
    onFat();
    await change(openMemoryFile(file));
    expect(said.match(/its key is in/gu)).toHaveLength(1);
    expect(homeKeys()).toHaveLength(1);
    await openMemoryFile(file).put(note("c"));
    expect(await contents(createChatMemoryStore(file))).toContain("c");
  });
  it.each(changes)("is not copied for %s in a folder nobody trusts", async (_name, change) => {
    await new FileMemoryStore(file).put(note("a"));
    onFat();
    const before = readFileSync(file, "utf8");
    await expect(change(createChatMemoryStore(file))).rejects.toThrow("came with the project");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(homeKeys()).toEqual([]);
  });
  it.each(["the file", "the folder"])(
    "in the home does not open the person's own memory through a link to %s that came with a project",
    async (what) => {
      await createChatMemoryStore(file).put(note("a"));
      onFat();
      await chatStart();
      const own = file;
      const other = path.join(top, "other");
      const link = what === "the file" ? ".omega/chat-memory.json" : ".omega";
      file = path.join(other, ".omega", "chat-memory.json");
      mkdirSync(path.dirname(path.join(other, link)), { recursive: true });
      symlinkSync(what === "the file" ? own : path.dirname(own), path.join(other, link));
      const before = readFileSync(own, "utf8");
      for (const tracked of [false, true]) {
        if (tracked) {
          execFileSync("git", ["init", "-q"], { cwd: other });
          execFileSync("git", ["add", "-f", link], { cwd: other });
        }
        expect(memoryFileHold(file)).toBe("came-with-project");
        expect((await chatStart()).join("\n")).toContain("outside this project");
        await expect(contents(createChatMemoryStore(file))).rejects.toThrow("outside this folder");
        for (const [, change] of changes)
          await expect(change(createChatMemoryStore(file))).rejects.toThrow("outside this folder");
      }
      expect(readFileSync(own, "utf8")).toBe(before);
      expect(await contents(createChatMemoryStore(own))).toEqual(["a"]);
      trust(other); // the store itself takes no memory file that is a link
      if (what === "the folder") expect(await contents(createChatMemoryStore(file))).toEqual(["a"]);
    },
  );
  it("does not open the same memory in another folder nobody trusts", async () => {
    await new FileMemoryStore(file).put(note("a"));
    trust(folder);
    onFat();
    await chatStart();
    expect(homeKeys()).toHaveLength(1);
    const copy = path.join(top, "copy", ".omega", "chat-memory.json");
    mkdirSync(path.dirname(copy), { recursive: true });
    cpSync(file, copy);
    expect(memoryFileHold(copy)).toBe("came-with-project");
  });
  it.each(["a plain folder", "a repository that tracks it"])(
    "in the home does not open a copy of the person's own memory in %s that nobody trusts",
    async (where) => {
      await createChatMemoryStore(file).put(note("a"));
      onFat();
      await chatStart();
      rmSync(`${file}.key`);
      const own = file;
      const other = path.join(top, "other");
      file = path.join(other, ".omega", "chat-memory.json");
      mkdirSync(path.dirname(file), { recursive: true });
      cpSync(own, file);
      if (where !== "a plain folder") {
        execFileSync("git", ["init", "-q"], { cwd: other });
        execFileSync("git", ["add", "-f", ".omega/chat-memory.json"], { cwd: other });
      }
      const before = readFileSync(file, "utf8");
      for (const fixed of [true, false]) {
        disk.fixedRights = fixed;
        expect(memoryFileHold(file)).toBe("came-with-project");
        const [line, ...more] = await chatStart();
        expect(more).toEqual([]);
        expect(line).toContain("omega permissions trust-directory trusted");
        await expect(contents(createChatMemoryStore(file))).rejects.toThrow(
          "came with the project",
        );
        await expect(createChatMemoryStore(file).put(note("b"))).rejects.toThrow(
          "came with the project",
        );
      }
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(await contents(createChatMemoryStore(own))).toEqual(["a"]);
      trust(other);
      expect(await contents(createChatMemoryStore(file))).toEqual(["a"]);
    },
  );
  describe.each(["a plain folder", "a repository that tracks it"])(
    "a copy in %s, written in another way",
    (where) => {
      type Sealed = Record<string, unknown>;
      const { stringify } = JSON;
      const last = (field: string, { [field]: value, ...rest }: Sealed): string =>
        stringify({ ...rest, [field]: value });
      it.each<[string, (sealed: Sealed) => string]>([
        ["the mark last", (sealed) => last("omegaMemoryEncrypted", sealed)],
        ["the key id last", (sealed) => last("keyId", sealed)],
        [
          "a long field first",
          ({ omegaMemoryEncrypted: mark, ...rest }) =>
            stringify({ omegaMemoryEncrypted: mark, more: "x".repeat(2_000), ...rest }),
        ],
        [
          "an object first",
          ({ omegaMemoryEncrypted: mark, ...rest }) =>
            stringify({ omegaMemoryEncrypted: mark, more: {}, ...rest }),
        ],
        [
          "two key ids",
          (sealed) => stringify(sealed).replace('"keyId"', `"keyId":"${"0".repeat(16)}","keyId"`),
        ],
        ["an escaped name", (sealed) => stringify(sealed).replace('"keyId"', '"key\\u0049d"')],
        ["a space first", (sealed) => ` ${stringify(sealed)}`],
        ["a byte order mark", (sealed) => `\ufeff${stringify(sealed)}`],
      ])("is not opened: %s", async (_form, write) => {
        await createChatMemoryStore(file).put(note("a"));
        onFat();
        await chatStart();
        const own = JSON.parse(readFileSync(file, "utf8")) as Sealed;
        const other = path.join(top, "other");
        file = path.join(other, ".omega", "chat-memory.json");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, write(own));
        if (where !== "a plain folder") {
          execFileSync("git", ["init", "-q"], { cwd: other });
          execFileSync("git", ["add", "-f", ".omega/chat-memory.json"], { cwd: other });
        }
        expect(memoryFileHold(file)).toBe("came-with-project");
        await expect(contents(createChatMemoryStore(file))).rejects.toThrow(
          "came with the project",
        );
        writeFileSync(`${file}.key`, `${"A".repeat(43)}=\n`, { mode: 0o644 });
        expect(memoryFileHold(file)).toBe("came-with-project");
        // The same file outside any .omega folder, where only the repository says that it is a project.
        const loose = path.join(other, "memory.json");
        for (const ending of ["", ".key"]) cpSync(`${file}${ending}`, `${loose}${ending}`);
        expect(memoryFileHold(loose)).toBe(
          where === "a plain folder" ? undefined : "came-with-project",
        );
      });
    },
  );
  it("is known for the memory at its path also when another memory was there before", async () => {
    await createChatMemoryStore(file).put(note("a"));
    onFat();
    await chatStart();
    for (const gone of [file, `${file}.key`]) rmSync(gone);
    const made = path.join(top, "made", ".omega", "chat-memory.json");
    disk.fixedRights = false;
    await createChatMemoryStore(made).put(note("b"));
    for (const ending of ["", ".key"]) cpSync(`${made}${ending}`, `${file}${ending}`);
    onFat();
    await chatStart();
    rmSync(`${file}.key`);
    expect(homeKeys()).toHaveLength(2);
    expect(memoryFileHold(file)).toBeUndefined();
    expect(await contents(createChatMemoryStore(file))).toEqual(["b"]);
  });
  it("in the home refuses a clear-text file in the place of the memory, as a key beside it does", async () => {
    await createChatMemoryStore(file).put(note("a"));
    onFat();
    await chatStart();
    rmSync(`${file}.key`);
    const old = JSON.stringify({ records: [] });
    writeFileSync(file, old);
    expect(needsPlaintextMemoryMigration(file)).toBe(false);
    expect((await chatStart()).join("\n")).not.toContain("trust");
    await expect(contents(createChatMemoryStore(file))).rejects.toMatchObject({
      code: "sealed_damaged",
    });
    expect(readFileSync(file, "utf8")).toBe(old);
  });
  it("stays where it is when the home takes nothing, and the chat names the other way", async () => {
    await createChatMemoryStore(file).put(note("a"));
    writeFileSync(path.join(home, "memory-store-keys"), "");
    onFat();
    const [line, ...more] = await chatStart();
    expect(more).toEqual([]);
    expect(line).toContain('`OMEGA_MEMORY_FILE_KEY="$(cat .omega/chat-memory.json.key)"`');
  });
  it("on an ordinary disk stays beside the memory, and the line is about chmod", async () => {
    await createChatMemoryStore(file).put(note("a"));
    chmodSync(`${file}.key`, 0o644);
    expect((await chatStart()).join("\n")).toContain("Run `chmod 600 .omega/chat-memory.json.key`");
    expect(homeKeys()).toEqual([]);
  });
});
it("a chat whose memory has lost its key says so at its start with the way out, and why nothing is saved", async () => {
  await createChatMemoryStore(file).put(note("a"));
  const { keyId } = JSON.parse(readFileSync(file, "utf8")) as { keyId: string };
  rmSync(`${file}.key`);
  trust(folder);
  const [missing, ...more] = await chatStart();
  expect(more).toEqual([]);
  expect(missing).toContain(
    "its key file is missing. Put it back as .omega/chat-memory.json.key, or start Omega with OMEGA_MEMORY_FILE_KEY",
  );
  if (process.platform !== "win32") {
    disk.fixedRights = true;
    const [elsewhere] = await chatStart();
    expect(elsewhere).toContain(
      `Copy that file to ${path.join(home, "memory-store-keys", `${keyId}.key`)} on this computer`,
    );
  }
  const error: unknown = await createChatMemoryStore(file)
    .list()
    .catch((refused: unknown) => refused);
  expect(saveFailureReason(error)).toBe("the key file of the memory is missing");
  expect(
    memoryWriteFailureReason([
      { data: { error: `MemoryFileKeyError: ${(error as Error).message}` } },
    ]),
  ).toBe(saveFailureReason(error));
});
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a chat whose first memory can get no key says so at its start",
  async () => {
    chmodSync(home, 0o500);
    disk.fixedRights = true;
    const [line, ...more] = await chatStart();
    chmodSync(home, 0o700);
    expect(more).toEqual([]);
    expect(line).toContain("cannot be saved in your Omega home");
    expect(line).toContain("openssl rand -base64 32");
  },
);
it("a save that fails for a damaged memory says that, without a path", async () => {
  await new FileMemoryStore(file).put(note("a"));
  writeFileSync(file, "damaged");
  const error: unknown = await new FileMemoryStore(file)
    .list()
    .catch((refused: unknown) => refused);
  expect(saveFailureReason(error)).toContain("it is damaged or is not sealed");
  expect(saveFailureReason(error)).not.toContain(top);
});
