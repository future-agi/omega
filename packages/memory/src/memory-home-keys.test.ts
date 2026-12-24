/** A memory on a disk that gives every file the same rights (FAT, NTFS): its key is in the Omega home. */
import { spawn } from "node:child_process";
import type * as FsPromises from "node:fs/promises";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimedKeyId, claimKey, dropClaim, homeKeyFile } from "./memory-home-keys.js";
import { MemoryFileCipher } from "./stores/memory-file-encryption.js";
import { FileMemoryStore } from "./stores/memory.js";

/** Every file below one of these folders can be read by all users, whatever it is created with. */
const disk = vi.hoisted(() => ({ fixed: [] as string[] }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FsPromises>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      if (disk.fixed.some((folder) => String(args[0]).startsWith(folder))) {
        const stat = handle.stat.bind(handle);
        handle.stat = (async () => {
          const stats = await stat();
          stats.mode |= 0o077;
          return stats;
        }) as typeof handle.stat;
      }
      return handle;
    },
  };
});

const note = (content: string) => ({
  ...{ kind: "note" as const, scope: "workspace" as const, workspaceId: "ws" },
  ...{ tags: [], importance: 0.5, content },
});
let top: string;
let usb: string;
let home: string;
let file: string;
beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-home-keys-"));
  usb = path.join(top, "usb");
  home = path.join(top, "home");
  file = path.join(usb, ".omega", "memory.json");
  mkdirSync(usb);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_MEMORY_FILE_KEY", undefined);
  disk.fixed = [usb];
});
afterEach(() => {
  disk.fixed = [];
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});
const contents = async (at = file): Promise<string[]> =>
  (await new FileMemoryStore(at).list()).map(({ content }) => content).sort();
const keys = (): string[] =>
  existsSync(path.join(home, "memory-store-keys"))
    ? readdirSync(path.join(home, "memory-store-keys")).filter((name) => name.endsWith(".key"))
    : [];
const idOf = (at: string): string =>
  (JSON.parse(readFileSync(at, "utf8")) as { keyId: string }).keyId;
/** A memory as 1.9 left it on such a disk: sealed, with its key beside it. */
async function memoryWithKeyBeside(): Promise<void> {
  disk.fixed = [];
  await new FileMemoryStore(file).put(note("old"));
  chmodSync(`${file}.key`, 0o755);
  disk.fixed = [usb];
}

describe.skipIf(process.platform === "win32")(
  "a memory on a disk that gives every file the same rights",
  () => {
    it("keeps its key in the home, private, and opens at the next start", async () => {
      await new FileMemoryStore(file).put(note("a"));
      expect(
        readdirSync(path.dirname(file)).filter(
          (name) => name.includes("key") || name.includes("rights"),
        ),
      ).toEqual([]);
      expect(keys()).toEqual([`${idOf(file)}.key`]);
      expect(statSync(homeKeyFile(idOf(file))).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(home, "memory-store-keys")).mode & 0o777).toBe(0o700);
      await new FileMemoryStore(file).put(note("b"));
      expect(await contents()).toEqual(["a", "b"]);
      expect(await new FileMemoryStore(file).exportEncryptionKey()).toBe(
        readFileSync(homeKeyFile(idOf(file)), "utf8").trim(),
      );
    });

    it("an ordinary disk keeps the key beside the memory", async () => {
      disk.fixed = [];
      await new FileMemoryStore(file).put(note("a"));
      expect(existsSync(`${file}.key`)).toBe(true);
      expect(existsSync(home)).toBe(false);
    });

    it("opens when the disk is mounted somewhere else", async () => {
      await new FileMemoryStore(file).put(note("a"));
      renameSync(usb, path.join(top, "elsewhere"));
      disk.fixed = [path.join(top, "elsewhere")];
      const moved = path.join(top, "elsewhere", ".omega", "memory.json");
      await new FileMemoryStore(moved).put(note("b"));
      expect(await contents(moved)).toEqual(["a", "b"]);
      expect(keys()).toHaveLength(1);
    });

    it("on another computer says where the key is, changes nothing, and opens once the key file is there", async () => {
      await new FileMemoryStore(file).put(note("a"));
      const [before, key, id] = [
        readFileSync(file, "utf8"),
        readFileSync(homeKeyFile(idOf(file)), "utf8"),
        idOf(file),
      ];
      vi.stubEnv("OMEGA_HOME", path.join(top, "other-home"));
      for (const attempt of [() => contents(), () => new FileMemoryStore(file).put(note("b"))]) {
        const error = await attempt().then(
          () => new Error("not refused"),
          (refused: Error) => refused,
        );
        expect(error).toMatchObject({ name: "MemoryFileKeyError", code: "key_missing" });
        expect(error.message).toContain("Nothing is lost");
        expect(error.message).toContain(`memory-store-keys/${id}.key`);
      }
      expect(readFileSync(file, "utf8")).toBe(before);
      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", key.trim());
      expect(await contents()).toEqual(["a"]);
      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", undefined);
      mkdirSync(path.dirname(homeKeyFile(id)), { recursive: true, mode: 0o700 });
      writeFileSync(homeKeyFile(id), key, { mode: 0o600 });
      expect(await contents()).toEqual(["a"]);
    });

    it("says that a key from the environment is the wrong one for a memory with a key of its own", async () => {
      await new FileMemoryStore(file).put(note("a"));
      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", Buffer.alloc(32, 7).toString("base64"));
      await expect(contents()).rejects.toMatchObject({ code: "key_mismatch" });
      await expect(contents()).rejects.toThrow("start it without that variable");
      await expect(
        new FileMemoryStore(file, { encryption: { key: Buffer.alloc(32, 7) } }).list(),
      ).rejects.not.toThrow("without that variable");
    });

    it("never puts what the file calls its key into a path", async () => {
      await new FileMemoryStore(file).put(note("a"));
      const id = idOf(file);
      writeFileSync(file, readFileSync(file, "utf8").replace(id, `../${id}`));
      await expect(contents()).rejects.toMatchObject({ code: "key_missing" });
    });

    it("two stores that make the first memory at the same time agree on one key", async () => {
      const stores = Array.from({ length: 6 }, () => new FileMemoryStore(file));
      await Promise.all(stores.map((store, index) => store.put(note(`n${index}`))));
      expect(await contents()).toHaveLength(6);
      expect(keys()).toHaveLength(1);
    });

    it("only one of two processes gives a memory its key", () => {
      expect(claimKey(file, "a".repeat(16))).toBe(true);
      expect(claimKey(file, "b".repeat(16))).toBe(false);
      expect(claimedKeyId(file)).toBe("a".repeat(16));
      dropClaim(file, "b".repeat(16));
      expect(claimedKeyId(file)).toBe("a".repeat(16));
      dropClaim(file, "a".repeat(16));
      expect(claimedKeyId(file)).toBeUndefined();
    });

    it("makes a new key when the first save was cut off and its key was removed", async () => {
      claimKey(path.join(usb, ".omega", "memory.json"), "a".repeat(16));
      mkdirSync(path.dirname(file), { recursive: true });
      await new FileMemoryStore(file).put(note("a"));
      expect(await contents()).toEqual(["a"]);
    });

    it("refuses the save, and says why, when the home takes no key", async () => {
      writeFileSync(home, "not a folder");
      const error = await new FileMemoryStore(file).put(note("a")).then(
        () => new Error("not refused"),
        (refused: Error) => refused,
      );
      expect(error.message).toContain(
        "could not be saved in the Omega home either, so nothing was saved",
      );
      expect(existsSync(file)).toBe(false);
    });

    it("uses a home on such a disk too, and refuses a key there that chmod can protect", async () => {
      disk.fixed = [usb, home];
      await new FileMemoryStore(file).put(note("a"));
      chmodSync(homeKeyFile(idOf(file)), 0o644);
      expect(await contents()).toEqual(["a"]);
      disk.fixed = [usb];
      await expect(contents()).rejects.toThrow("Run chmod 600 on it");
    });

    describe("with its key still beside it", () => {
      it("stays closed until that key is copied into the home, and keeps the old file", async () => {
        await memoryWithKeyBeside();
        const old = readFileSync(`${file}.key`, "utf8");
        await expect(contents()).rejects.toMatchObject({ code: "key_invalid" });
        expect(keys()).toEqual([]);
        const kept = await MemoryFileCipher.keepKeyInHome(file);
        expect(kept).toEqual({ beside: `${file}.key`, kept: homeKeyFile(idOf(file)) });
        expect(statSync(kept!.kept).mode & 0o777).toBe(0o600);
        expect(readFileSync(`${file}.key`, "utf8")).toBe(old);
        await new FileMemoryStore(file).put(note("new"));
        expect(await contents()).toEqual(["new", "old"]);
        rmSync(`${file}.key`);
        expect(await contents()).toEqual(["new", "old"]);
        expect(await MemoryFileCipher.keepKeyInHome(file)).toBeUndefined();
      });

      it("does not copy a key that does not open it", async () => {
        await memoryWithKeyBeside();
        const other = path.join(top, "other", "memory.json");
        await new FileMemoryStore(other).put(note("x"));
        cpSync(`${other}.key`, `${file}.key`);
        expect(await MemoryFileCipher.keepKeyInHome(file)).toBeUndefined();
        const damaged = JSON.parse(readFileSync(other, "utf8")) as { data: string };
        writeFileSync(
          file,
          JSON.stringify({ ...damaged, data: Buffer.from("no").toString("base64") }),
        );
        await expect(MemoryFileCipher.keepKeyInHome(file)).rejects.toMatchObject({
          code: "sealed_damaged",
        });
        expect(keys()).toEqual([]);
      });

      it("gets a key in the home when nothing was saved with the old one yet", async () => {
        await memoryWithKeyBeside();
        rmSync(file);
        rmSync(`${file}.tombstones.json`, { force: true });
        await new FileMemoryStore(file).put(note("a"));
        expect(await contents()).toEqual(["a"]);
        expect(keys()).toEqual([`${idOf(file)}.key`]);
      });
    });

    it("a process that is killed while it writes a key leaves no part of one under its name", async () => {
      const script = `import { writeHomeKey } from ${JSON.stringify(new URL("../dist/memory-home-keys.js", import.meta.url).href)};
      for (;;) writeHomeKey("${"c".repeat(16)}", ${JSON.stringify("k".repeat(44))});`;
      for (let round = 0; round < 5; round += 1) {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...process.env, OMEGA_HOME: home },
          stdio: "ignore",
        });
        await vi.waitFor(() => expect(existsSync(homeKeyFile("c".repeat(16)))).toBe(true), {
          timeout: 20_000,
          interval: 5,
        });
        const ended = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await ended;
        expect(readFileSync(homeKeyFile("c".repeat(16)), "utf8")).toBe(`${"k".repeat(44)}\n`);
      }
    });
  },
);
