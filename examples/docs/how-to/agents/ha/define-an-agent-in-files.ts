// How-to: define an agent in files. Variation: load the same AgentSpec file in code. From the
// directory that holds omega.agent.json, this runs the spec on the built-in echo model.
import { readFile } from "node:fs/promises";
import { createOmega, parseAgentSpec } from "@omega/core";

export async function main(specFile = "omega.agent.json") {
  const spec = parseAgentSpec(JSON.parse(await readFile(specFile, "utf8"))); // (1)
  const app = createOmega({ agents: [spec] }); // (2)
  const result = await app.run("Merged: add CSV export; fix login timeout");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
