// The command behind the Checkpoint blocks of "Guard a support agent". `checkpoint.ts <step>` runs
// that step's file against scripted OpenAI replies (no key, no network) and prints what the step
// prints; step 6 keeps its approval inbox in a temporary file. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
// `checkpoint.ts queue [file]` plays step 6's first turn the same way and leaves its refund request
// pending in .omega/refund-permissions.json (or `file`), for `omega permissions list` and `approve`.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createProviderFromModel } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@future-agi/omega-core/testing";
import { main as step1, refundsPaid } from "./01-refund-agent.ts";
import { main as step2 } from "./02-redact-personal-data.ts";
import { main as step3 } from "./03-block-leaks.ts";
import { main as step4, reviewQueue } from "./04-own-policy.ts";
import { main as step5 } from "./05-run-middleware.ts";
import { FULL_REFUND, main as step6, runTurn } from "./06-reviewer-edits.ts";
import { INBOX_TURN_1, STEP1, STEP2, STEP3, STEP4, STEP5, STEP6 } from "./replies.ts";

/** Each step's scripted replies and the function that runs it. */
export const STEPS: Readonly<Record<string, readonly [readonly ReplayExchange[], () => Promise<unknown>]>> = {
  "1": [STEP1, () => step1()],
  "2": [STEP2, () => step2()],
  "3": [STEP3, () => step3()],
  "4": [STEP4, () => step4()],
  "5": [STEP5, () => step5()],
  "6": [STEP6, () => withTempFile((file) => step6(undefined, file))]
};

/** Run `run` with a file in a new temporary directory, and remove the directory afterwards. */
export async function withTempFile<T>(run: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "guard-a-support-agent-"));
  try {
    return await run(join(dir, "refund-permissions.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Clear what earlier runs in this process left behind: refunds paid and answers held for review. */
export function reset() {
  refundsPaid.length = 0;
  reviewQueue.length = 0;
}

/**
 * Step 6's first turn, keyless: the customer asks for the full refund, the policy will not pay it,
 * and the request waits in `file` (a new conversation each run, as in step 6).
 */
export async function queue(file = join(".omega", "refund-permissions.json")) {
  reset();
  mkdirSync(dirname(file), { recursive: true });
  const { result } = await withReplay({ exchanges: INBOX_TURN_1 }, () =>
    runTurn(createProviderFromModel(MODELS.openai), file, `chat-${randomUUID()}`, FULL_REFUND)
  );
  const refund = result.toolResults.find((call) => call.name === "issue_refund");
  console.log(`issue_refund ok=${refund?.ok}: queued in ${file} for a reviewer`);
  console.log(`agent: ${result.content}`);
  return result;
}

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  if (step === "queue") return { result: await queue(process.argv[3]), requests: [] };
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}, and queue.`);
  reset();
  const [exchanges, run] = entry;
  return withReplay({ exchanges }, run);
}

if (process.argv[1] === import.meta.filename) await main();
