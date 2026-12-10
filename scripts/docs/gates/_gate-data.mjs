/**
 * @module gates/_gate-data
 *
 * Data files that configure a gate (word lists, allowlists, the risky-tool list). A gate reads the
 * checked tree's copy, `<root>/scripts/docs/gates/<name>`, and falls back to the copy beside this
 * module, so a fixture tree in a test runs with the real lists unless it brings its own. A file
 * that exists but does not parse is an error the gate reports, never a silent empty list.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** `{ file, data }`, `{ file, error }`, or `{ missing: true }` for `scripts/docs/gates/<name>`. */
export function readGateJson(root, name) {
  const own = path.join(root, "scripts/docs/gates", name);
  const absolute = existsSync(own) ? own : path.join(HERE, name);
  const file = `scripts/docs/gates/${name}`;
  if (!existsSync(absolute)) return { file, missing: true };
  try {
    return { file, data: JSON.parse(readFileSync(absolute, "utf8")) };
  } catch (error) {
    return { file, error: `${file} is not JSON (${error.message})` };
  }
}
