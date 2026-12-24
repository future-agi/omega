import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLockFile, readLockFile } from "./lock-file.js";
import { decodeStoreText, encodeStoreText, storeKeyFilePath } from "./store-encryption.js";

// Android refuses every hard link an app makes with EACCES, in a directory the app can write to.
const refusal = vi.hoisted(() => ({
  code: "EACCES",
  beforeRefusal: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const linkSync = (from: string, to: string): never => {
    refusal.beforeRefusal?.();
    throw Object.assign(new Error(`${refusal.code}: link '${from}' -> '${to}'`), {
      code: refusal.code,
      syscall: "link",
    });
  };
  return { ...actual, default: { ...actual, linkSync }, linkSync };
});

let home = "";
const context = () => ({
  label: "workflow-runs",
  file: path.join(home, "workflow-runs.json"),
  env: { OMEGA_HOME: home },
});

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-no-links-"));
  refusal.code = "EACCES";
  refusal.beforeRefusal = undefined;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("where the system refuses hard links", () => {
  it.each(["EACCES", "EPERM", "ENOTSUP"])(
    "the store key is created once, private, and opens the store again (%s)",
    (code) => {
      refusal.code = code;
      const sealed = encodeStoreText("runs", context());
      const keyFile = storeKeyFilePath({ OMEGA_HOME: home });
      const key = readFileSync(keyFile, "utf8");
      if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
      expect(decodeStoreText(sealed, context())).toBe("runs");
      encodeStoreText("more runs", context());
      expect(readFileSync(keyFile, "utf8")).toBe(key);
      expect(readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    },
  );

  it("a key another process creates in the same moment is used, never replaced", () => {
    const keyFile = storeKeyFilePath({ OMEGA_HOME: home });
    const theirs = `${Buffer.alloc(32, 7).toString("base64")}\n`;
    refusal.beforeRefusal = () => writeFileSync(keyFile, theirs, { mode: 0o600 });
    const sealed = encodeStoreText("runs", context());
    expect(readFileSync(keyFile, "utf8")).toBe(theirs);
    expect(decodeStoreText(sealed, context())).toBe("runs");
  });

  it("any other link error still says the key could not be created", () => {
    refusal.code = "EIO";
    expect(() => encodeStoreText("runs", context())).toThrow(/could not be read or created/);
  });

  it("a lock file is still exclusive and complete", () => {
    const lock = path.join(home, "a.lock");
    expect(createLockFile(lock, "mine")).toBe(true);
    expect(createLockFile(lock, "theirs")).toBe(false);
    expect(readLockFile(lock)).toBe("mine");
  });
});
