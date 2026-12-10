// The command behind the output blocks of "An agent with gated change proposals". It runs the two
// weeks against the scripted model (no key, no network): the real OpenAI provider code parses the
// scripted replies, and the organs, tools, approvals, stores and gates are the real runtime. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> compare
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { compareLines, gateLines, learnLines, week2Lines, weekLines } from "./report.ts";
import { main as scenario } from "./scenario.ts";
import { scriptedModel } from "./scripted-model.ts";
import { traceLines } from "./trace.ts";

/** Run both weeks keyless in a temporary directory, then remove the directory. */
export async function keyless<T = Awaited<ReturnType<typeof scenario>>>(
  after?: (result: Awaited<ReturnType<typeof scenario>>) => T
) {
  const dir = mkdtempSync(join(tmpdir(), "self-improving-agent-"));
  try {
    const run = () => scenario({ provider: createProviderFromModel(MODELS.openai), dir });
    const out = await withRoutedReplay(MODELS.openai, scriptedModel, run);
    const derived = after ? after(out.result) : (out.result as T);
    return { ...out, derived };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Result = Awaited<ReturnType<typeof scenario>>;

export const PARTS: Readonly<Record<string, (result: Result) => string[]>> = {
  compare: compareLines,
  week1: (result) => weekLines(result.week1),
  learn: (result) => learnLines(result.learned),
  gate: gateLines,
  week2: week2Lines,
  trace: traceLines
};

export async function main(part = process.argv[2] ?? "compare") {
  const print = PARTS[part];
  if (print === undefined) throw new Error(`No part ${part}; the parts are ${Object.keys(PARTS).join(", ")}.`);
  const { result, requests, derived: lines } = await keyless(print);
  for (const line of lines) console.log(line);
  return { lines, result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
