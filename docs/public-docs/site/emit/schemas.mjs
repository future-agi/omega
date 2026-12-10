/**
 * @module emit/schemas
 *
 * The JSON Schemas `omega schema <kind>` prints (docs spec A4.6 item 5, DP-10), published
 * with the site: every `schemas/<kind>.schema.json` at the repository root is copied to the
 * same path in the output, byte for byte. Each file's `$id` already names that path
 * (`https://omega.futureagi.dev/schemas/agent-spec.schema.json`), so it stays stable
 * whatever host serves the docs. A schema without an `$id` gets `urn:omega:schema:<kind>`,
 * which never changes with the host either. A file that does not parse as a JSON object
 * with a `$schema` fails the build, rather than being published as a schema.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentContext } from "./_agent.mjs";

export const SCHEMAS_DIR = "schemas";
const SCHEMA_FILE = /^([a-z0-9][a-z0-9-]*)\.schema\.json$/;

/** `[{ kind, file, text, title }]` for every schema file of the repository, sorted by kind. */
export function schemaFiles(repoRoot) {
  let names = [];
  try {
    names = readdirSync(path.join(repoRoot, SCHEMAS_DIR)).filter((name) => SCHEMA_FILE.test(name)).sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    const kind = SCHEMA_FILE.exec(name)[1];
    const file = `${SCHEMAS_DIR}/${name}`;
    let text = readFileSync(path.join(repoRoot, file), "utf8");
    let schema;
    try {
      schema = JSON.parse(text);
    } catch (error) {
      throw new Error(`${file}: not JSON (${error.message})`);
    }
    if (!schema || typeof schema !== "object" || Array.isArray(schema) || typeof schema.$schema !== "string") {
      throw new Error(`${file}: a published schema must be a JSON object with a $schema`);
    }
    if (typeof schema.$id !== "string") text = `${JSON.stringify({ $id: `urn:omega:schema:${kind}`, ...schema }, null, 2)}\n`;
    return { kind, file, text, title: typeof schema.title === "string" ? schema.title : kind };
  });
}

export const emitter = {
  name: "schemas",
  order: 49,
  async emit(site) {
    const context = agentContext(site);
    for (const schema of schemaFiles(site.repoRoot)) {
      context.record(schema.file, schema.text);
      await site.writeFile(schema.file, schema.text);
    }
  }
};
