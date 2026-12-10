// The run, session and approval stores are encrypted at rest, and preload.ts gives each test file one random
// OMEGA_STORE_KEY. A child process (the built CLI, or a TypeScript file that loads the preload again) that opens a
// store the test or another child wrote needs that same key, so every environment the docs examples build for a
// child passes it on: the hand-built ones name it, and the filters that drop the shell's OMEGA_* variables keep it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "../how-to/tools/ht1/omega-cli.ts";
import { childEnv } from "../how-to/workflows/hw1/plumbing.ts";

const DOCS = fileURLToPath(new URL("../", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
/** A filter that drops every OMEGA_* variable: `^OMEGA_`, `^(?:OMEGA_` or `^(OMEGA_` with nothing excepted after it. */
const DROPS_EVERY_OMEGA = /\^(?:\(\?:|\()?OMEGA_(?=[|)/])/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return /\.(?:ts|mts|mjs)$/.test(entry.name) && path !== SELF ? [path] : [];
  });
}

test("the preload set a store key, and the workflow and tools how-to helpers pass it to their children", () => {
  const key = process.env.OMEGA_STORE_KEY;
  assert.ok(key, "preload.ts sets OMEGA_STORE_KEY");
  assert.equal(childEnv("/tmp").OMEGA_STORE_KEY, key, "hw1/plumbing.ts childEnv");
  assert.equal(cleanEnv().OMEGA_STORE_KEY, key, "ht1/omega-cli.ts cleanEnv");
});

test("the workflow provider process gets the store key, so the parent can read the run store it wrote", () => {
  const file = join(DOCS, "integrations/ix2/workflow-providers/provider-process.ts");
  assert.match(readFileSync(file, "utf8"), /env: \{[^\n}]*OMEGA_STORE_KEY: process\.env\.OMEGA_STORE_KEY[^\n}]*\}/);
});

test("the eval how-tos' scratch project passes the store key, so the test reads the runs.json its CLI wrote", () => {
  const file = join(DOCS, "how-to/production/hp2/support/omega-cli.ts");
  assert.match(readFileSync(file, "utf8"), /^ {4}OMEGA_STORE_KEY: process\.env\.OMEGA_STORE_KEY,/m);
});

test("no environment filter under examples/docs drops OMEGA_STORE_KEY with the other OMEGA_* variables", () => {
  const dropping = sources(DOCS).flatMap((file) =>
    readFileSync(file, "utf8").split("\n").flatMap((line, index) =>
      DROPS_EVERY_OMEGA.test(line) ? [`${relative(DOCS, file)}:${index + 1}`] : []));
  assert.deepEqual(dropping, [], "write OMEGA_(?!STORE_KEY$) so the child keeps the test's store key");
});
