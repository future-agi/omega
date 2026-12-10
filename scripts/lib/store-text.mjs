/**
 * Test-only reader for the run, session and approval file stores, which are encrypted at rest by default
 * (packages/core/src/store-encryption.ts). A test that checks what a store holds on disk reads it here instead
 * of with `readFile`: an encrypted file is decrypted with the key the store used (OMEGA_STORE_KEY, else
 * `store.key` in `$OMEGA_HOME` or `~/.omega`), and a plain JSON file is returned as it is.
 *
 * It mirrors the file format of store-encryption.ts (header line `omega-encrypted-store v2 aes-256-gcm <kid> <store>`,
 * or `omega-encrypted-store v1 aes-256-gcm <kid>` from the first release, then base64 of IV, tag and ciphertext;
 * additional data is the header line). It reads the store kind from the header instead of checking it against a
 * store, so it opens any store's file. core's store-encryption-format.test.ts
 * checks that the two agree. Plain JavaScript, like home-write-guard.mjs, so vitest, node:test examples and cookbook
 * tests load it without a build.
 *
 * A test that changes a store file by hand writes it back with `writeStoreFile` or `writeStoreFileSync`: a file the
 * store encrypted is encrypted again for the same kind of store (the store refuses a plain file in its place), and
 * a plain file stays plain.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const FORMAT = "omega-encrypted-store";

function storeKey(env) {
  const configured = env.OMEGA_STORE_KEY?.trim();
  if (configured) return /^[0-9a-fA-F]{64}$/.test(configured) ? Buffer.from(configured, "hex") : Buffer.from(configured, /[-_]/.test(configured) ? "base64url" : "base64");
  // Where the process that wrote the store looked: $OMEGA_HOME, else ~/.omega with HOME as `env` gives it.
  const home = env.OMEGA_HOME?.trim() ? path.resolve(env.OMEGA_HOME.trim()) : path.join(env.HOME?.trim() || homedir(), ".omega");
  return Buffer.from(readFileSync(path.join(home, "store.key"), "utf8").trim(), "base64");
}

/** The plain text of store file contents `text`: decrypted when encrypted, else unchanged. */
export function decodeStoreFileText(text, env = process.env) {
  if (!text.startsWith(`${FORMAT} `)) return text;
  const newline = text.indexOf("\n");
  const header = text.slice(0, newline).trim();
  const sealed = Buffer.from(text.slice(newline + 1).trim(), "base64");
  const decipher = createDecipheriv("aes-256-gcm", storeKey(env), sealed.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(header, "utf8"));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
}

/** True when `text` is an encrypted store file. */
export function isEncryptedStoreFileText(text) {
  return text.startsWith(`${FORMAT} `);
}

/** Read a store file's plain text (sync). */
export function readStoreFileSync(file, env = process.env) {
  return decodeStoreFileText(readFileSync(file, "utf8"), env);
}

/** Read a store file's plain text. */
export async function readStoreFile(file, env = process.env) {
  return decodeStoreFileText(await readFile(file, "utf8"), env);
}

/** Read and parse a store file (sync). */
export function readStoreJsonSync(file, env = process.env) {
  return JSON.parse(readStoreFileSync(file, env));
}

/** Read and parse a store file. */
export async function readStoreJson(file, env = process.env) {
  return JSON.parse(await readStoreFile(file, env));
}

/** The text to write for `text` at `file`: encrypted again for the store kind in the file's current v2 header when it is encrypted, else `text`. */
function resealed(current, text, env) {
  if (!current.startsWith(`${FORMAT} `)) return text;
  const fields = current.slice(0, current.indexOf("\n")).trim().split(" ");
  if (fields[1] !== "v2" || fields.length !== 5) throw new Error("writeStoreFile: the file on disk is not a v2 encrypted store file");
  const key = storeKey(env);
  const kid = createHash("sha256").update("omega store key id\0").update(key).digest("hex").slice(0, 16);
  const header = `${FORMAT} v2 aes-256-gcm ${kid} ${fields[4]}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(header, "utf8"));
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return `${header}\n${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}\n`;
}

/** Replace the plain text of the existing store file `file` with `text` (sync), keeping it encrypted when it is. */
export function writeStoreFileSync(file, text, env = process.env) {
  writeFileSync(file, resealed(readFileSync(file, "utf8"), text, env), "utf8");
}

/** Replace the plain text of the existing store file `file` with `text`, keeping it encrypted when it is. */
export async function writeStoreFile(file, text, env = process.env) {
  await writeFile(file, resealed(await readFile(file, "utf8"), text, env), "utf8");
}
