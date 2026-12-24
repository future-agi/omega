/**
 * A configured key file may lie in a folder that is a link: the folder is resolved once, and the new key is written in the real one. A folder that
 * changes meanwhile gets no key, and a link at the key's own name is not written through.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `after` runs once, right after the store looked at (`lstat`) or resolved (`realpath`) `target`. */
const hook = vi.hoisted(() => ({
  call: "",
  target: "",
  after: undefined as (() => void) | undefined,
  noHardLinks: "",
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const watched =
    (name: "lstat" | "realpath") =>
    async (target: string, ...rest: unknown[]) => {
      const result = await (actual[name] as (...args: unknown[]) => Promise<unknown>)(
        target,
        ...rest,
      );
      const after = hook.call === name && target === hook.target ? hook.after : undefined;
      if (after !== undefined) {
        hook.after = undefined;
        after();
      }
      return result;
    };
  return {
    ...actual,
    lstat: watched("lstat"),
    realpath: watched("realpath"),
    link: async (from: string, to: string) => {
      if (hook.noHardLinks !== "" && hook.call === "link" && hook.after !== undefined) {
        const { after } = hook;
        hook.after = undefined;
        after();
      }
      if (hook.noHardLinks !== "")
        throw Object.assign(new Error(`${hook.noHardLinks}: link`), { code: hook.noHardLinks }); // Android answers EACCES
      return actual.link(from, to);
    },
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const note = {
  kind: "note" as const,
  scope: "workspace" as const,
  workspaceId: "ws",
  tags: [],
  importance: 0.5,
  content: "kept",
};

let dir: string;
let real: string;
let link: string;
let elsewhere: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-key-linked-")));
  [real, link, elsewhere] = [
    path.join(dir, "real"),
    path.join(dir, "link"),
    path.join(dir, "elsewhere"),
  ];
  mkdirSync(path.join(real, "sub"), { recursive: true });
  mkdirSync(elsewhere);
  symlinkSync(real, link);
});
afterEach(() => {
  Object.assign(hook, { call: "", target: "", after: undefined, noHardLinks: "" });
  rmSync(dir, { recursive: true, force: true });
});
const store = (keyFile: string): InstanceType<typeof FileMemoryStore> =>
  new FileMemoryStore(path.join(dir, "memory.json"), { encryption: { keyFile } });
const after = (call: string, target: string, run: () => void): void => {
  Object.assign(hook, { call, target, after: run });
};

describe.skipIf(process.platform === "win32")(
  "a new configured key in a folder that is a link",
  () => {
    it.each(["", "EPERM", "EACCES"])(
      "is made in the real folder, and the record is saved (a hard link is refused with: %j)",
      async (noHardLinks) => {
        hook.noHardLinks = noHardLinks;
        const saved = await store(path.join(link, "key")).put(note);
        expect(readdirSync(real).sort()).toEqual(["key", "sub"]); // the key, and no temp file
        expect(statSync(path.join(real, "key")).mode & 0o777).toBe(0o600);
        expect((await store(path.join(link, "key")).get(saved.id))?.content).toBe("kept");
        expect((await store(path.join(real, "key")).get(saved.id))?.content).toBe("kept");
      },
    );

    it.each(["", "EPERM", "EACCES"])(
      "is made behind a link to a link, and below a link (a hard link is refused with: %j)",
      async (noHardLinks) => {
        hook.noHardLinks = noHardLinks;
        symlinkSync(path.join(link, "sub"), path.join(dir, "second"));
        await store(path.join(dir, "second", "key")).put(note);
        expect(readdirSync(path.join(real, "sub"))).toEqual(["key"]);
        await new FileMemoryStore(path.join(dir, "other.json"), {
          encryption: { keyFile: path.join(link, "sub", "key2") },
        }).put(note);
        expect(readdirSync(path.join(real, "sub")).sort()).toEqual(["key", "key2"]);
      },
    );

    it("does not replace a key that is there", async () => {
      const key = Buffer.alloc(32, 7).toString("base64");
      writeFileSync(path.join(real, "key"), key, { mode: 0o600 });
      await store(path.join(link, "key")).put(note);
      expect(readFileSync(path.join(real, "key"), "utf8")).toBe(key);
    });

    it("is not written through a link at its own name", async () => {
      symlinkSync(path.join(elsewhere, "key"), path.join(real, "key"));
      await expect(store(path.join(link, "key")).put(note)).rejects.toThrow();
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(existsSync(path.join(dir, "memory.json"))).toBe(false);
    });
  },
);

describe.skipIf(process.platform === "win32")("a folder that changes while the key is made", () => {
  it("a plain folder exchanged for a link after the look at it: no key is made", async () => {
    after("lstat", real, () => {
      renameSync(real, path.join(dir, "moved"));
      symlinkSync(elsewhere, real);
    });
    await expect(store(path.join(real, "key")).put(note)).rejects.toMatchObject({
      code: "MEM_STORE_FILE_REFUSED",
      reason: "parent_is_symlink",
    });
    expect(hook.after).toBeUndefined();
    expect([
      readdirSync(elsewhere),
      readdirSync(path.join(dir, "moved")),
      existsSync(path.join(dir, "memory.json")),
    ]).toEqual([[], ["sub"], false]);
  });

  it("the real folder exchanged for a link after it was resolved: no key is made", async () => {
    after("realpath", link, () => {
      renameSync(real, path.join(dir, "moved"));
      symlinkSync(elsewhere, real);
    });
    await expect(store(path.join(link, "key")).put(note)).rejects.toMatchObject({
      code: "MEM_STORE_FILE_REFUSED",
      reason: "parent_is_symlink",
    });
    expect(hook.after).toBeUndefined();
    expect([
      readdirSync(elsewhere),
      readdirSync(path.join(dir, "moved")),
      existsSync(path.join(dir, "memory.json")),
    ]).toEqual([[], ["sub"], false]);
  });

  it.each([
    ["real", "EPERM"],
    ["link", "EPERM"],
    ["real", "EACCES"],
    ["link", "EACCES"],
  ])(
    "without hard links, the folder (%s, %s) exchanged for a link before the key is written under its lock: no key is made",
    async (name, code) => {
      hook.noHardLinks = code;
      after("link", "", () => {
        renameSync(real, path.join(dir, "moved"));
        symlinkSync(elsewhere, real);
      });
      await expect(store(path.join(dir, name, "key")).put(note)).rejects.toMatchObject({
        code: "MEM_STORE_FILE_REFUSED",
      });
      expect(hook.after).toBeUndefined();
      expect([
        readdirSync(elsewhere),
        readdirSync(path.join(dir, "moved")),
        existsSync(path.join(dir, "memory.json")),
      ]).toEqual([[], ["sub"], false]);
    },
  );

  it("the link pointed at another folder after it was resolved: that folder gets no key, and nothing is sealed with a key the configured name does not give", async () => {
    after("realpath", link, () => {
      rmSync(link);
      symlinkSync(elsewhere, link);
    });
    await expect(store(path.join(link, "key")).put(note)).rejects.toMatchObject({ code: "ENOENT" });
    expect(hook.after).toBeUndefined();
    expect([readdirSync(elsewhere), existsSync(path.join(dir, "memory.json"))]).toEqual([
      [],
      false,
    ]);
    const saved = await store(path.join(link, "key")).put(note); // the next save makes a key where the link points now
    expect((await store(path.join(link, "key")).get(saved.id))?.content).toBe("kept");
  });
});
