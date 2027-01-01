// The command behind the Checkpoint blocks of "Build a chatbot that remembers". `checkpoint.ts <step>`
// runs that step's file against recorded OpenAI replies (no key, no network) and prints what the
// step prints. `checkpoint.ts <step> memory` prints instead the memory block of each system prompt
// the model was sent, with the ids that change on every run masked. Every step keeps its memory in
// a new temporary directory, removed afterwards. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-remember-the-conversation.ts";
import { main as step2 } from "./02-remember-the-user.ts";
import { EMAIL, EXAMPLE_KEY, TURN, main as step3 } from "./03-keep-secrets-out.ts";
import { main as step4 } from "./04-switch-the-store.ts";
import { main as step5 } from "./05-erase-a-user.ts";
import { STEP1, STEP2, STEP4, STEP5, step3 as step3Replies } from "./replies.ts";

/** Run `run` with a new temporary directory, and remove the directory afterwards. */
export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "chatbot-with-memory-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Each step's recorded replies and the function that runs it. */
export const STEPS: Readonly<Record<string, readonly [readonly ReplayExchange[], () => Promise<unknown>]>> = {
  "1": [STEP1, () => withTempDir((dir) => step1(undefined, join(dir, "memory.json")))],
  "2": [STEP2, () => withTempDir((dir) => step2(undefined, join(dir, "memory.json")))],
  "3": [step3Replies(TURN.text, EMAIL, EXAMPLE_KEY), () => withTempDir((dir) => step3(undefined, join(dir, "memory.json")))],
  "4": [STEP4, () => withTempDir((dir) => step4(undefined, dir))],
  "5": [STEP5, () => withTempDir((dir) => step5(undefined, join(dir, "memory.json")))]
};

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [exchanges, run] = entry;
  return withReplay({ exchanges }, run);
}

/** The memory block the runtime appended to a system prompt, or "" when it recalled nothing. */
export const memoryBlock = (system: string) => {
  const at = system.indexOf("Memory context");
  if (at === -1) return "";
  const block = system.slice(at);
  return /\[(?:session|user|org|project|team|agent|global)\]/.test(block) ? block : "";
};

/** The block with its record ids, timestamps and current date, which change on every run, replaced by "…", "<time>" and "<date>". */
export const maskIds = (block: string) =>
  block.replace(/\b(ctxv|mem)_[0-9a-f-]+/g, "$1_…").replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>").replace(/^(Current date \(UTC\): )[\d-]+\./m, "$1<date>.").replace(/ t=\d{4}-\d{2}-\d{2}\b/g, " t=<date>");

/** Run a step without its own output, and print the memory block of every model call that had one. */
export async function printMemoryBlocks(step: string): Promise<readonly string[]> {
  const print = console.log;
  console.log = () => {};
  let requests: readonly RecordedRequest[];
  try {
    ({ requests } = await main(step));
  } finally {
    console.log = print;
  }
  const blocks = requests.map((request) => memoryBlock(request.view.system)).filter((block) => block !== "");
  for (const block of blocks) console.log(maskIds(block));
  return blocks;
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[3] === "memory") await printMemoryBlocks(process.argv[2] ?? "1");
  else await main();
}
