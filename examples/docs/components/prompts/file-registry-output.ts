// The output block under FilePromptRegistry: runs file-registry.ts on a file in a new temporary
// directory (removed afterwards) and prints what the two registries saw. Ids are random, so the
// script prints how they relate instead of their values.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./file-registry.ts";

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-prompts-"));
  try {
    const { v1, v2, latest, unknown, file } = await example(join(dir, "prompts.json"));
    return [
      `writer created version ${v1.version}, colleague created version ${v2.version}`,
      `version 2 points back to version 1: ${v2.previousVersionId === v1.id}`,
      `writer's latestVersion: version ${latest?.version}`,
      `unknown id: ${String(unknown)}`,
      `file: format version ${file.version}, ${file.versions.length} prompt versions`
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
