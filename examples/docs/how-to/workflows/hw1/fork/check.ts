// The check on "Fork a run from a checkpoint": answer a ticket in a formal tone, then fork the run
// from the checkpoint before the draft with a friendly tone. Both drafts come from recorded model
// replies. Prints the original run's checkpoints, both replies, the lookups made, and the store as
// `omega workflow list` shows it. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { rmSync } from "node:fs";
import { join } from "node:path";
import { FileWorkflowRunStore, workflowRunEvidence } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { omega, redact, tempDir } from "../plumbing.ts";
import { answer, fork } from "./reply.ts";
import { orderLookups } from "./services.ts";

export const FORMAL = "Dear customer, order A-1042 is delayed until 4 October; we apologise for the wait.";
export const FRIENDLY = "Hi! Your order A-1042 is running late and should reach you on 4 October.";

const draft = (id: string, tone: string, text: string) =>
  replyExchange(MODELS.openai, { id, text }, {
    system: "Write a one-sentence reply to the customer, in the tone you are given.",
    tools: [],
    userIncludes: [`Tone: ${tone}. Order A-1042 is delayed until 4 October.`]
  });

/** The writer's two drafts: the original run's, then the fork's. */
export const fixture: ReplayFixture = { exchanges: [draft("01", "formal", FORMAL), draft("02", "friendly", FRIENDLY)] };

export async function main(): Promise<string[]> {
  const dir = tempDir("omega-howto-fork-");
  const store = new FileWorkflowRunStore(join(dir, ".omega/workflow-runs.json"));
  try {
    const lookupsBefore = orderLookups();
    const { result: [original, forked] } = await withReplay(fixture, async () => {
      const first = await answer({ orderId: "A-1042", tone: "formal" }, store);
      return [first, await fork(first, "draft", { tone: "friendly" }, store)] as const;
    });
    const unchanged = (await store.get(original.id))!;
    const labels = { [original.id]: "<original>", [forked.id]: "<fork>" };
    const list = omega(dir, ["workflow", "list"]);
    return [
      "checkpoints of the original run:",
      ...workflowRunEvidence(original).checkpoints.map((checkpoint) =>
        `  ${checkpoint.phase} ${checkpoint.superstep}, next [${checkpoint.nextNodeIds.join(", ")}]` +
        (checkpoint.id === forked.metadata?.forkedAt ? "  <- forked here" : "")),
      `original: ${String(unchanged.run.output)}`,
      `fork:     ${String(forked.run.output)}`,
      `order lookups: ${orderLookups() - lookupsBefore}`,
      "",
      "$ omega workflow list",
      redact(list.stdout.trimEnd(), labels)
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
