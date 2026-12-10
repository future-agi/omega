import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeStoreFileText, writeStoreFileSync } from "../../../scripts/lib/store-text.mjs";
import { StoreKeyError, decodeStoreText, encodeStoreText, isEncryptedStoreText, storeKeyFilePath } from "./store-encryption.js";

let home = "";
const context = (env: Record<string, string | undefined>) => ({ label: "workflow-runs", file: path.join(home, "workflow-runs.json"), env });

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-store-format-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("store-encryption file format", () => {
  it("the test reader in scripts/lib/store-text.mjs decrypts what the stores write", () => {
    const env = { OMEGA_STORE_KEY: randomBytes(32).toString("base64") };
    const text = encodeStoreText("[1,2,3]\n", context(env));
    expect(isEncryptedStoreText(text)).toBe(true);
    expect(decodeStoreFileText(text, env)).toBe("[1,2,3]\n");
    expect(decodeStoreText(text, context(env))).toBe("[1,2,3]\n");
  });

  it("the test writer in scripts/lib/store-text.mjs encrypts again for the same kind of store", async () => {
    const env = { OMEGA_STORE_KEY: randomBytes(32).toString("base64") };
    const file = context(env).file;
    await writeFile(file, encodeStoreText("[1]\n", context(env)), "utf8");
    writeStoreFileSync(file, "[2]\n", env);
    const text = await readFile(file, "utf8");
    expect(text.split("\n")[0]).toMatch(/^omega-encrypted-store v2 aes-256-gcm [0-9a-f]{16} workflow-runs$/);
    expect(decodeStoreText(text, context(env))).toBe("[2]\n");
  });

  it("a header of an unknown format version is OMEGA_STORE_UNREADABLE, not read as plain", () => {
    const env = { OMEGA_STORE_KEY: randomBytes(32).toString("base64") };
    const text = encodeStoreText("{}", context(env)).replace(/^omega-encrypted-store v2 /, "omega-encrypted-store v3 ");
    let caught: unknown;
    try {
      decodeStoreText(text, context(env));
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ name: "StoreKeyError", code: "OMEGA_STORE_UNREADABLE" });
  });

  it("each write uses a fresh IV", () => {
    const env = { OMEGA_STORE_KEY: randomBytes(32).toString("hex") };
    expect(encodeStoreText("same", context(env))).not.toBe(encodeStoreText("same", context(env)));
  });

  it("a changed file fails closed with OMEGA_STORE_DECRYPT_FAILED", () => {
    const env = { OMEGA_STORE_KEY: randomBytes(32).toString("base64") };
    const [header, body] = encodeStoreText("{\"a\":1}", context(env)).split("\n");
    const bytes = Buffer.from(body!, "base64");
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    let caught: unknown;
    try {
      decodeStoreText(`${header}\n${bytes.toString("base64")}\n`, context(env));
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ name: "StoreKeyError", code: "OMEGA_STORE_DECRYPT_FAILED" });
  });

  it("an OMEGA_STORE_KEY that is not 32 bytes is refused without echoing it", () => {
    const value = randomBytes(16).toString("base64");
    let caught: unknown;
    try {
      encodeStoreText("x", context({ OMEGA_STORE_KEY: value }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StoreKeyError);
    expect((caught as StoreKeyError).code).toBe("OMEGA_STORE_KEY_INVALID");
    expect((caught as Error).message).not.toContain(value);
  });

  it("a key file other users can read is refused with a chmod line", async () => {
    if (process.platform === "win32") return;
    const env = { OMEGA_HOME: home };
    encodeStoreText("x", context(env));
    const keyFile = storeKeyFilePath(env);
    const keyText = (await readFile(keyFile, "utf8")).trim();
    await chmod(keyFile, 0o644);
    let caught: unknown;
    try {
      encodeStoreText("x", context(env));
    } catch (error) {
      caught = error;
    }
    expect((caught as StoreKeyError).code).toBe("OMEGA_STORE_KEY_FILE_UNSAFE");
    expect((caught as Error).message).toContain("chmod 600");
    expect((caught as Error).message).not.toContain(keyText);
  });

  it("a second writer reuses the key file the first one made", () => {
    const env = { OMEGA_HOME: home };
    const first = encodeStoreText("one", context(env));
    const second = encodeStoreText("two", context(env));
    expect(first.split(" ")[3]?.split("\n")[0]).toBe(second.split(" ")[3]?.split("\n")[0]);
    expect(decodeStoreText(first, context(env))).toBe("one");
  });

  it("OMEGA_STORE_ENCRYPTION=off writes plain text and makes no key", () => {
    const env = { OMEGA_HOME: home, OMEGA_STORE_ENCRYPTION: "off" };
    expect(encodeStoreText("[]\n", context(env))).toBe("[]\n");
    expect(() => decodeStoreText("[]\n", context(env))).not.toThrow();
  });
});
