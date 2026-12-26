#!/usr/bin/env node
/**
 * Writes the table of known keys, packages/core/src/secret-key-starts.ts, to everybody who reads it: the same file into the packages
 * that have no way to core's own files, and its rows into the two Python packages. With `--check` nothing is written, and the exit
 * code is 1 when one of them is not as the table says.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const TABLE = "packages/core/src/secret-key-starts.ts";
const COPIES = [
  "packages/memory/src/guards/secret-key-starts.ts",
  "packages/cli/src/secret-key-starts.ts",
  "packages/agent-server/src/deploy/secret-key-starts.ts",
  "packages/studio-ui/src/secret-key-starts.ts",
];
const BRIDGE = "sdks/python/omega_bridge/_secret_text.py";
const CLIENT = "sdks/python/omega_client/src/omega_client/_key_starts.py";

const read = (file) => {
  try {
    return readFileSync(new URL(file, root), "utf8");
  } catch {
    return "";
  }
};
const table = read(TABLE);
const { KEY_STARTS, SURE_KEYS, NAMED_KEYS } = await import(new URL(TABLE, root).href);

const quoted = (text) => {
  if (text.includes('"') || text.endsWith("\\"))
    throw new Error(`Python can not write ${text} as it stands`);
  return `r"${text}"`;
};
const rows = (keys) =>
  keys.map(({ start, pattern }) => `    ("${start}", ${quoted(pattern)}),\n`).join("");

const bridge = read(BRIDGE);
const from = bridge.indexOf("_KEY_STARTS = (\n") + "_KEY_STARTS = (\n".length;
const to = bridge.indexOf("\n)\n", from) + 1;
const wanted = new Map(COPIES.map((file) => [file, table]));
wanted.set(BRIDGE, bridge.slice(0, from) + rows(KEY_STARTS) + bridge.slice(to));
wanted.set(
  CLIENT,
  `"""Keys that are known by how they begin: a piece that each key of the row has, and the form.

Written by scripts/sync-key-starts.mjs from ${TABLE}. A new form gets its row there.
"""
KEY_STARTS = (
${rows([...KEY_STARTS, ...NAMED_KEYS])})
# Something else can look like one of the others, if seldom: they are hidden, but no bundle is refused for them.
SURE_KEYS = (
${rows(SURE_KEYS)})
`,
);

const stale = [...wanted].filter(([file, text]) => read(file) !== text);
if (process.argv.includes("--check")) {
  for (const [file] of stale)
    console.error(`${file} is not as ${TABLE} says. Run: node scripts/sync-key-starts.mjs`);
  process.exitCode = stale.length === 0 ? 0 : 1;
} else {
  for (const [file, text] of stale) {
    writeFileSync(fileURLToPath(new URL(file, root)), text);
    console.log(`written: ${file}`);
  }
}
