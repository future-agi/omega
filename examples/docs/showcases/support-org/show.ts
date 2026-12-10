// The command behind the output blocks of "A support organization of agents". It runs one part of
// the showcase against the scripted model (no key, no network): the real OpenAI provider code
// parses the scripted replies, and memory goes through the real pgvector driver to a stand-in
// database client that answers its SQL. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> scenario
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel, type MemoryStore } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { pgStandIn } from "../../integrations/memory/m06/pgvector-stand-in.ts";
import { PRODUCTION, openOrgMemory } from "./memory.ts";
import { main as release } from "./release.ts";
import { main as scenario, type ScenarioOptions } from "./scenario.ts";
import { supportModel } from "./scripted-model.ts";
import { main as trace } from "./trace.ts";
import { refundsPaid } from "./tools.ts";

/** The showcase's stores in a new temporary directory, and pgvector over a stand-in database. */
export function keylessOptions(
  dir: string,
  openMemory?: () => Promise<MemoryStore>
): ScenarioOptions {
  const database = pgStandIn(); // one "database" for every process of the run
  return {
    provider: createProviderFromModel(MODELS.openai), // built inside the replay, so it uses it
    openMemory: openMemory ?? (() => openOrgMemory({ ...PRODUCTION, client: database })),
    dir
  };
}

/** Run `part` of the showcase keyless in a temporary directory, then remove the directory. */
export async function keyless<T>(
  part: (options: ScenarioOptions) => Promise<T>,
  openMemory?: () => Promise<MemoryStore>
) {
  const dir = mkdtempSync(join(tmpdir(), "support-org-"));
  refundsPaid.length = 0;
  try {
    const run = () => part(keylessOptions(dir, openMemory));
    return await withRoutedReplay(MODELS.openai, supportModel, run);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const PARTS: Readonly<Record<string, (options: ScenarioOptions) => Promise<unknown>>> = {
  scenario,
  release,
  trace
};

export async function main(part = process.argv[2] ?? "scenario") {
  const run = PARTS[part];
  const parts = Object.keys(PARTS).join(", ");
  if (run === undefined) throw new Error(`No part ${part}; the parts are ${parts}.`);
  return keyless(run);
}

if (process.argv[1] === import.meta.filename) await main();
