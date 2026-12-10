// Load every definition in a directory. A bad file is reported with its error and skipped; the
// good files still load, in file-name order, and the first file to claim a name keeps it.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentDefinitions } from "@omega/core";

export async function main(dir = fileURLToPath(new URL("./agents", import.meta.url))) {
  const { definitions, errors } = loadAgentDefinitions(dir);
  for (const loaded of definitions) {
    console.log(`loaded  ${basename(loaded.sourcePath)}: ${loaded.definition.name}`);
  }
  for (const error of errors) {
    const line = error.line !== undefined ? ` (line ${error.line})` : "";
    console.log(`skipped ${basename(error.sourcePath)}: ${error.code}${line}`);
  }
  return { definitions, errors };
}

if (process.argv[1] === import.meta.filename) await main();
