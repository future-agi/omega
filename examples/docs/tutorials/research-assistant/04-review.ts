// Tutorial "Build a research assistant", step 4: a society reviews the verified claims and
// writes the brief. A reviewer names what the claims do not answer; a writer, handed the review,
// writes a brief from the verified claims only. This file is the whole assistant.
import {
  createMockDecompositionProvider,
  createProviderFromModel,
  runSociety,
  type SocietyRunResult
} from "@omega/core";
import { QUESTION, liveWeb } from "./01-researcher.ts";
import { research } from "./03-verified-claims.ts";

export async function reviewClaims(claims: readonly string[], model: string) {
  const numbered = claims.map((claim, index) => `${index + 1}) ${claim}`).join("\n");
  return runSociety(
    QUESTION,
    [
      { id: "rita", name: "Rita", capabilities: "checks claims for errors and gaps" }, // (1)
      { id: "wes", name: "Wes", capabilities: "writes a short brief from reviewed claims" }
    ],
    { societyId: "research-review" },
    {
      roles: [
        { name: "reviewer", description: "checks claims for errors and gaps", required: true },
        { name: "writer", description: "writes a short brief from reviewed claims", required: true }
      ],
      decompositionProvider: createMockDecompositionProvider([ // (2)
        {
          id: "review",
          role: "review",
          dependsOn: [],
          objective: `Check these verified claims against the question "${QUESTION}" ` +
            `and name what they do not answer.\n${numbered}`,
          successCriterion: "every gap in the claims is named"
        },
        {
          id: "brief",
          role: "implement",
          dependsOn: ["review"], // (3)
          objective: `Answer "${QUESTION}" in at most four sentences, from these claims only, ` +
            "keeping each claim's URL next to the sentence that uses it, and say what the " +
            `review found missing.\n${numbered}`,
          successCriterion: "a brief that uses only the claims and cites their URLs"
        }
      ]),
      workerProvider: createProviderFromModel(model),
      maxPeerRounds: 0, // (4)
      termination: { maxWallClockMs: 300_000 }
    }
  );
}

/** The reply a member handed back for one subtask, read from the society's trace. */
export function replyOf(society: SocietyRunResult, subtaskId: string): string | undefined {
  const replies = society.trace.events.filter(
    (event) =>
      event.kind === "agent.message.sent" &&
      event.message?.intent === "response" &&
      event.message.metadata?.subtaskId === subtaskId
  );
  const content = replies.at(-1)?.message?.content;
  return typeof content === "string" ? content : undefined;
}

export async function main(model = "openai:gpt-4o-mini", web = liveWeb()) {
  const { outcomes, verified } = await research(model, web);
  const rejected = outcomes.filter((outcome) => outcome.decision !== "promote").length;
  console.log(`claims: ${verified.length} verified, ${rejected} rejected`);
  if (verified.length === 0) { // (6)
    console.log("brief: none, because no claim was verified");
    return { society: undefined, brief: undefined, verified };
  }

  const society = await reviewClaims(verified, model);
  for (const run of society.subtaskExecution ?? []) {
    console.log(`${run.subtaskId}: ${run.assignee} ${run.state}`);
  }
  const written = society.subtaskExecution?.some(
    (run) => run.subtaskId === "brief" && run.state === "done"
  );
  const brief = written === true ? replyOf(society, "brief") : undefined; // (5)
  console.log(`status: ${society.status}`);
  console.log(`brief: ${brief ?? "none, because the writer did not finish"}`);
  return { society, brief, verified };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
