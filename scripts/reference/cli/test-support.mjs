import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "./schema-lite.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * The committed schema (Lane A: schemas/reference-model.schema.json), or the file named by
 * $REFERENCE_SCHEMA. Undefined before Lane A lands, in which case schema assertions are skipped
 * and every other assertion still runs.
 */
export function loadSchema() {
  const file = process.env.REFERENCE_SCHEMA || path.join(REPO, "schemas", "reference-model.schema.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

export function assertValid(shard) {
  const schema = loadSchema();
  if (schema) assert.deepEqual(validate(schema, shard).slice(0, 10), []);
}
