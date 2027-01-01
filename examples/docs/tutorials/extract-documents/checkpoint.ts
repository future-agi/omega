// The command behind the Checkpoint blocks of "Extract structured data from a pile of documents".
// `checkpoint.ts <step>` runs that step's file against the stand-in model of replies.ts (no key, no
// network) and prints what the step prints. Steps 3 and 4 run on files written to a temporary
// directory: step 3 on the fifty-file pile, step 4 on the sample documents plus a scan.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RecordedRequest, withRoutedReplay } from "@future-agi/omega-core/testing";
import { describeInput } from "../../how-to/models/hm1/send-images-and-files/check.ts";
import { INSTRUCTIONS, main as step1 } from "./01-one-invoice.ts";
import { main as step2 } from "./02-repair.ts";
import { main as step3 } from "./03-extract-a-folder.ts";
import { main as step4 } from "./04-scanned-invoices.ts";
import { DATE_RULE, main as step5 } from "./05-score-the-fields.ts";
import { copyDocuments, writePile, writeScan } from "./pile.ts";
import { MODEL, standIn } from "./replies.ts";

/** Run `run` with a new temporary directory, and remove the directory afterwards. */
export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "extract-documents-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The one request that carried an image, as the lines of its user message. */
export function scanRequest(requests: readonly RecordedRequest[]): string[] {
  const scan = requests.find((request) => JSON.stringify(request.body).includes("input_image"));
  if (scan === undefined) throw new Error("No request carried an image.");
  return [`the scan went to ${new URL(scan.url).host} as one user message:`, ...describeInput(scan)];
}

/** Each step's run, and what to print from its requests afterwards. */
export const STEPS: Readonly<Record<string, {
  run: () => Promise<unknown>;
  after?: (requests: readonly RecordedRequest[]) => string[];
}>> = {
  "1": { run: () => step1() },
  "2": { run: () => step2() },
  "3": {
    run: () => withTempDir((dir) => {
      writePile(dir);
      return step3(undefined, dir, join(dir, "out", "invoices.csv"));
    })
  },
  "4": {
    run: () => withTempDir((dir) => {
      copyDocuments(dir);
      writeScan(dir);
      return step4(undefined, dir);
    }),
    after: scanRequest
  },
  "5": {
    run: async () => {
      console.log("with the instructions of step 1:");
      const before = await step5();
      console.log("with the date rule added to them:");
      const after = await step5(undefined, `${INSTRUCTIONS} ${DATE_RULE}`);
      return [before, after];
    }
  }
};

export async function main(step = process.argv[2] ?? "1") {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const { result, requests } = await withRoutedReplay(MODEL, standIn, entry.run);
  for (const line of entry.after?.(requests) ?? []) console.log(line);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
