import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeStoreText, encodeStoreText, storeKeyFilePath } from "./store-encryption.js";

// store.key is checked and read through one open file: a symlink renamed over it between the check and the read
// must not change the key the store uses. The node:fs wrapper below runs `hook.afterStat` once, right after the
// first stat of the key file (lstatSync by path, or fstatSync of an open descriptor), so the swap lands exactly there.
const hook = vi.hoisted(() => ({ keyFile: "", afterStat: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fire = (target: unknown): void => {
    const run = hook.afterStat;
    if (run === undefined || (typeof target !== "number" && target !== hook.keyFile)) return;
    hook.afterStat = undefined;
    run();
  };
  const afterStat = <T extends (...args: never[]) => unknown>(operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args: unknown[]) {
        const result: unknown = Reflect.apply(target, receiver, args);
        fire(args[0]);
        return result;
      }
    });
  const lstatSync = afterStat(actual.lstatSync);
  const fstatSync = afterStat(actual.fstatSync);
  return { ...actual, default: { ...actual, lstatSync, fstatSync }, lstatSync, fstatSync };
});

let home = "";
const context = (env: Record<string, string | undefined>) => ({ label: "workflow-runs", file: path.join(home, "workflow-runs.json"), env });

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-store-key-read-"));
});

afterEach(async () => {
  hook.afterStat = undefined;
  hook.keyFile = "";
  await rm(home, { recursive: true, force: true });
});

describe("the store key file is read through one descriptor", () => {
  it("store.key is read through one descriptor: a symlink swapped in after the open is not followed", async () => {
    if (process.platform === "win32") return;
    const env = { OMEGA_HOME: home };
    encodeStoreText("first", context(env));
    const keyFile = storeKeyFilePath(env);
    const ownKey = (await readFile(keyFile, "utf8")).trim();

    // Another 0600 key file, and a symlink to it renamed over store.key right after the key file is checked.
    const otherKeyFile = path.join(home, "other.key");
    await writeFile(otherKeyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
    const { renameSync, symlinkSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
    hook.keyFile = keyFile;
    let swapped = false;
    hook.afterStat = () => {
      const link = path.join(home, "store.key.swap");
      symlinkSync(otherKeyFile, link);
      renameSync(link, keyFile);
      swapped = true;
    };

    const text = encodeStoreText("second", context(env));
    expect(swapped).toBe(true);
    // The text was sealed with the key the checked file held, not the swapped-in one.
    expect(decodeStoreText(text, context({ OMEGA_STORE_KEY: ownKey }))).toBe("second");
  });

  it("a store.key that is a symlink is refused, even to a private key file", async () => {
    if (process.platform === "win32") return;
    const target = path.join(home, "real.key");
    await writeFile(target, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
    const { symlinkSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
    symlinkSync(target, path.join(home, "store.key"));
    let caught: unknown;
    try {
      encodeStoreText("x", context({ OMEGA_HOME: home }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ name: "StoreKeyError", code: "OMEGA_STORE_KEY_FILE_UNSAFE" });
  });
});
