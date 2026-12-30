// The command behind the tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that step's file
// against recorded OpenAI replies (no key, no network), on a fresh copy of sales.csv in a temporary
// directory, and prints what the step prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { withReplay, type RecordedRequest } from "@future-agi/omega-core/testing";
import { loadSales, main as step1, SALES_CSV } from "./01-load-the-csv.ts";
import { main as step2 } from "./02-ask-questions.ts";
import { main as step3 } from "./03-draw-a-chart.ts";
import { main as step4 } from "./04-check-the-figures.ts";
import { main as step5 } from "./05-analyst.ts";
import { EXCHANGES, QUESTIONS } from "./replies.ts";

export interface StepRun {
  /** Everything the step printed, line by line. */
  readonly printed: string[];
  readonly result: unknown;
  readonly requests: readonly RecordedRequest[];
  /** The temporary directory the step ran in, kept until `cleanup()`. */
  readonly dir: string;
  cleanup(): void;
}

/** Run one step against its recorded replies, in a new temporary directory. */
export async function runStep(step: string): Promise<StepRun> {
  const exchanges = EXCHANGES[step];
  if (exchanges === undefined) {
    throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(EXCHANGES).join(", ")}.`);
  }
  const dir = mkdtempSync(join(tmpdir(), "omega-data-analyst-"));
  const printed: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { printed.push(...args.join(" ").split("\n")); };
  try {
    const { result, requests } = await withReplay({ exchanges }, async () => {
      const provider = createProviderFromModel(MODELS.openai); // built inside the replay
      const sales = () => loadSales(join(dir, "sales.sqlite"));
      const charts = join(dir, "charts");
      if (step === "1") return step1(join(dir, "sales.sqlite"));
      if (step === "2") return step2(provider, sales());
      if (step === "3") return step3(provider, sales(), charts);
      if (step === "4") return step4(provider, sales(), charts);
      return step5(QUESTIONS.both, SALES_CSV, provider, join(dir, "out"));
    });
    return { printed, result, requests, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    console.log = log;
  }
}

export async function main(step = process.argv[2] ?? "1") {
  const run = await runStep(step);
  run.cleanup();
  for (const line of run.printed) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
