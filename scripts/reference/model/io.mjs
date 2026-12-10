import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** JSON with a trailing newline. Key order is the insertion order the builders use (stable). */
export const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * A shard file: the package envelope pretty-printed, but `modules` and `symbols` with ONE ELEMENT PER
 * LINE so git diffs are line-level and the site can stream them.
 */
export function shardText(shard) {
  const { modules, symbols, diagnostics, ...head } = shard;
  const lines = (items) => (items.length === 0 ? "[]" : `[\n${items.map((item) => `    ${JSON.stringify(item)}`).join(",\n")}\n  ]`);
  const headText = JSON.stringify(head, null, 2).replace(/\n\}$/, "");
  const tail = [`  "modules": ${lines(modules)}`, `  "symbols": ${lines(symbols)}`];
  if (diagnostics && diagnostics.length > 0) tail.push(`  "diagnostics": ${lines(diagnostics)}`);
  return `${headText},\n${tail.join(",\n")}\n}\n`;
}

/** Write only when the content changed. Returns true when the file was written. */
export function writeIfChanged(file, text) {
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return true;
}

export const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
