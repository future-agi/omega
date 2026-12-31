import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MODULE, SHA256, engineBytes, engineModule } from "./trajectdb-wasm.mjs";

const module = await readFile(MODULE, "utf8");

test("the module in the repository holds the file of the release, byte for byte", () => {
  assert.equal(createHash("sha256").update(engineBytes(module)).digest("hex"), SHA256);
});

test("the script writes a module that holds the file it was given", () => {
  const wasm = engineBytes(module);
  assert.deepEqual(engineBytes(engineModule(wasm)), wasm);
});

test("the script refuses any other file", () => {
  const wasm = Buffer.from(engineBytes(module));
  wasm[wasm.length >> 1] ^= 1;
  assert.throws(() => engineModule(wasm), /SHA-256/);
});
