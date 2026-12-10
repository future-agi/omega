// The command behind the output blocks of "A research society". It runs the society against the
// scripted model (no key, no network) and prints one part of what it did: the real OpenAI provider
// code parses the scripted replies, and the runtime, the forge, the checks, the ledger, the graph
// and the report check are all real. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> society
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { PARTS, describeRun, type Part } from "./print.ts";
import { societyModel } from "./scripted-model.ts";
import { runResearchSociety } from "./society.ts";

/** Run the whole society keyless in a temporary directory, then remove the directory. */
export async function keyless() {
  const dir = mkdtempSync(join(tmpdir(), "research-society-"));
  try {
    const run = () => runResearchSociety(createProviderFromModel(MODELS.openai), dir); // (1)
    return await withRoutedReplay(MODELS.openai, societyModel, run);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(part = process.argv[2] ?? "society") {
  if (!PARTS.includes(part as Part)) {
    throw new Error(`No part ${part}; the parts are ${PARTS.join(", ")}.`);
  }
  const { result, requests } = await keyless();
  const lines = describeRun(result, [part as Part]);
  for (const line of lines) console.log(line);
  return { run: result, requests, lines };
}

if (process.argv[1] === import.meta.filename) await main();
