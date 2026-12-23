/**
 * The first use of a memory file: the key and the file are created while others already use them. Each order that matters is forced, with a second
 * process where the other one is another process: no save is refused, there is one key, and a key that is really missing is still an error.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What another process does at one exact step of this one: once. */
const at = vi.hoisted(() => ({
  link: undefined as (() => void) | undefined,
  sealedLook: undefined as (() => void) | undefined,
  /** Before a key is renamed into place. */
  rename: undefined as (() => Promise<void>) | undefined,
  /** The code with which the disk refuses a hard link (Android answers EACCES); none when it makes them. */
  noHardLinks: undefined as string | undefined,
  /** Every file can be read by all users, whatever it is created with. */
  modeOfMount: false,
}));
function once(step: "link" | "sealedLook"): void {
  const other = at[step];
  at[step] = undefined;
  other?.();
}
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      const other = String(to).endsWith(".key") ? at.rename : undefined;
      if (other !== undefined) at.rename = undefined;
      await other?.();
      await real.rename(from, to);
    },
    lstat: async (name: string) => {
      const stats = await real.lstat(name);
      if (at.modeOfMount) stats.mode |= 0o055;
      return stats;
    },
    link: async (from: string, to: string) => {
      if (at.noHardLinks !== undefined)
        throw Object.assign(new Error(at.noHardLinks), { code: at.noHardLinks });
      await real.link(from, to);
      once("link");
    },
  };
});
vi.mock("./memory-file-durability.js", async (original) => {
  const real = await original<typeof import("./memory-file-durability.js")>();
  return {
    ...real,
    readStoreDocumentNoFollow: async (
      ...given: Parameters<typeof real.readStoreDocumentNoFollow>
    ) => {
      once("sealedLook");
      return await real.readStoreDocumentNoFollow(...given);
    },
  };
});
import { MemoryFileCipher, sealedMemoryFileKeyId } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";

let dir = "",
  file = "",
  key = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-first-key-"));
  file = join(dir, "memory.json");
  key = `${file}.key`;
  vi.stubEnv("OMEGA_MEMORY_FILE_KEY", "");
});
afterEach(() => {
  at.link = at.sealedLook = at.rename = undefined;
  at.noHardLinks = undefined;
  at.modeOfMount = false;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
const note = (content: string) => ({
  scope: "global" as const,
  kind: "semantic" as const,
  content,
  tags: [],
  importance: 0.5,
});
const contents = async () =>
  (await new FileMemoryStore(file).list()).map((record) => record.content).sort();

/** Another process that saves one record in `file` with the current source, and ends. */
function anotherProcessSaves(content: string): void {
  const outfile = join(dir, "other", "stores.mjs");
  if (!existsSync(outfile)) {
    const { buildSync } = createRequire(createRequire(import.meta.url).resolve("vite"))(
      "esbuild",
    ) as typeof import("esbuild");
    buildSync({
      entryPoints: [join(process.cwd(), "src", "stores", "memory.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
      packages: "external",
    });
  }
  const script = `import { FileMemoryStore } from ${JSON.stringify(pathToFileURL(outfile).href)};
    await new FileMemoryStore(process.argv[1]).put(${JSON.stringify(note(content))});`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, file], {
    stdio: "pipe",
    timeout: 60_000,
  });
}

describe("one store object", () => {
  it("creates the key for a save that comes while a look for the key is still running", async () => {
    const cipher = new MemoryFileCipher(file);
    const look = cipher.readyKey(false);
    const saves = ["a", "b", "c"].map((text) => cipher.seal(text));
    await expect(look).rejects.toMatchObject({ code: "key_missing" });
    const sealed = await Promise.all(saves);
    expect(await Promise.all(sealed.map((raw) => new MemoryFileCipher(file).open(raw)))).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(readdirSync(dir)).toEqual(["memory.json.key"]);
  });
  it("looks again after a look that failed, also when a save took its place", async () => {
    const cipher = new MemoryFileCipher(file);
    await expect(cipher.readyKey(false)).rejects.toMatchObject({ code: "key_missing" });
    const made = await cipher.readyKey(true);
    expect(await cipher.readyKey(false)).toEqual(made);
    expect(await new MemoryFileCipher(file).readyKey(false)).toEqual(made);
  });
  it("saves every one of many first records", async () => {
    const store = new FileMemoryStore(file),
      names = Array.from({ length: 12 }, (_, index) => `record ${String(index).padStart(2, "0")}`);
    const looks = names.map(() =>
      (store as unknown as { cipher: MemoryFileCipher }).cipher
        .readyKey(false)
        .catch(() => undefined),
    );
    await Promise.all(names.map((name) => store.put(note(name))));
    await Promise.all(looks);
    expect(await contents()).toEqual(names);
  });
});

describe("two processes", () => {
  it(
    "uses the key of one that made key and file between this one's look for the key and its look at the file",
    {
      timeout: 90_000,
    },
    async () => {
      at.sealedLook = () => anotherProcessSaves("theirs");
      const mine = await new MemoryFileCipher(file).seal("mine");
      expect(at.sealedLook).toBeUndefined();
      expect(sealedMemoryFileKeyId(mine)).toBe(sealedMemoryFileKeyId(readFileSync(file, "utf8")));
      await new FileMemoryStore(file).put(note("mine"));
      expect(await contents()).toEqual(["mine", "theirs"]);
    },
  );
  it(
    "lets the other one save while this one is putting the key in place",
    {
      timeout: 90_000,
    },
    async () => {
      let theirs = "";
      at.link = () => {
        const before = readFileSync(key, "utf8");
        anotherProcessSaves("theirs");
        theirs = readFileSync(key, "utf8");
        expect(theirs).toBe(before);
      };
      const mine = await new MemoryFileCipher(file).seal("mine"); // no store here: it holds the file's lock, and the other process waits for that
      expect(theirs).not.toBe("");
      expect(readFileSync(key, "utf8")).toBe(theirs);
      expect(sealedMemoryFileKeyId(mine)).toBe(sealedMemoryFileKeyId(readFileSync(file, "utf8")));
      expect(await contents()).toEqual(["theirs"]);
    },
  );
});

describe("a key file with a second name", () => {
  it("is used when that name is the temp of a writer that ended before it removed it", async () => {
    await new FileMemoryStore(file).put(note("first"));
    linkSync(key, `${key}.4321.0123456789ab.tmp`);
    await new FileMemoryStore(file).put(note("second"));
    expect(await contents()).toEqual(["first", "second"]);
  });
  it.each([
    ["another name", ["other.key"]],
    ["a third name", ["memory.json.key.4321.0123456789ab.tmp", "other.key"]],
  ])("is refused with %s", async (_, names) => {
    await new FileMemoryStore(file).put(note("first"));
    for (const name of names) linkSync(key, join(dir, name));
    await expect(contents()).rejects.toMatchObject({ reason: "target_is_hardlinked" });
  });
  it("is refused when a file with a temp's name is another file", async () => {
    await new FileMemoryStore(file).put(note("first"));
    linkSync(key, join(dir, "other.key"));
    writeFileSync(`${key}.4321.0123456789ab.tmp`, readFileSync(key), { mode: 0o600 });
    await expect(contents()).rejects.toMatchObject({ reason: "target_is_hardlinked" });
  });
});

it("a key that is missing is still an error, and no new one is made", async () => {
  await new FileMemoryStore(file).put(note("first"));
  const sealed = readFileSync(file, "utf8");
  rmSync(key);
  await expect(new FileMemoryStore(file).list()).rejects.toMatchObject({ code: "key_missing" });
  await expect(new FileMemoryStore(file).put(note("second"))).rejects.toMatchObject({
    code: "key_missing",
  });
  await expect(new MemoryFileCipher(file).seal("x")).rejects.toMatchObject({ code: "key_missing" });
  expect(existsSync(key)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(sealed);
});
describe("a configured key file", () => {
  const configured = () => new MemoryFileCipher(file, { keyFile: key });
  it("is used while the process that makes it still has its temp name for it, and when that name was left", async () => {
    const sealed: Promise<string>[] = [];
    at.link = () => void sealed.push(configured().seal("second"));
    sealed.push(configured().seal("first"));
    const first = await sealed[0]!;
    expect(sealed).toHaveLength(2);
    expect(await configured().open(first)).toBe("first");
    expect(await configured().open(await sealed[1]!)).toBe("second");
    linkSync(key, `${key}.4321.0123456789ab.tmp`);
    expect(await configured().open(first)).toBe("first");
  });
  it.each([
    ["another name", (made: string) => [`${made}.copy`]],
    ["a temp name of another file", (made: string) => [`${made}x.4321.0123456789ab.tmp`]],
    ["a third name", (made: string) => [`${made}.4321.0123456789ab.tmp`, `${made}.copy`]],
  ])("with %s is refused", async (_which, names) => {
    const sealed = await configured().seal("first");
    for (const name of names(key)) linkSync(key, name);
    await expect(configured().open(sealed)).rejects.toMatchObject({
      reason: "target_is_hardlinked",
    });
  });
});
describe.each(["EPERM", "EACCES"])("on a disk without hard links (%s)", (code) => {
  const shared = (name: string) =>
    new FileMemoryStore(join(dir, name), { encryption: { keyFile: key } });
  beforeEach(() => {
    at.noHardLinks = code;
  });
  it("two memories with one key file, made at the same moment, get one key", async () => {
    let theirs: Promise<unknown> | undefined;
    at.rename = async () => {
      // The other one looks for a key, finds none and makes its own, if nothing stops it.
      theirs = shared("b.json").put(note("b"));
      await Promise.race([theirs, new Promise((resolve) => setTimeout(resolve, 700))]);
    };
    await shared("a.json").put(note("a"));
    await theirs;
    expect(theirs).toBeDefined();
    for (const name of ["a", "b"])
      expect((await shared(`${name}.json`).list()).map((record) => record.content)).toEqual([name]);
    expect(readdirSync(dir).sort()).toEqual(["a.json", "b.json", "memory.json.key"]);
  });
  it("a key that is there is used, and is not replaced", async () => {
    await shared("a.json").put(note("a"));
    const made = readFileSync(key, "utf8");
    await shared("b.json").put(note("b"));
    expect(readFileSync(key, "utf8")).toBe(made);
    if (process.platform !== "win32") expect(statSync(key).mode & 0o777).toBe(0o600);
  });
  it.skipIf(process.platform === "win32")(
    "that lets all users read every file, nothing is saved with a key of its own",
    async () => {
      at.modeOfMount = true;
      await expect(new FileMemoryStore(file).put(note("a"))).rejects.toMatchObject({
        code: "key_invalid",
        message: expect.stringContaining("nothing was saved"),
      });
      expect(readdirSync(dir)).toEqual([]);
      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", Buffer.alloc(32, 7).toString("base64"));
      await new FileMemoryStore(file).put(note("b"));
      expect((await new FileMemoryStore(file).list()).map((record) => record.content)).toEqual([
        "b",
      ]);
      expect(readdirSync(dir)).toEqual(["memory.json"]);
    },
  );
});
