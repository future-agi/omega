// The command behind "Check that it works" on "Review research with a society": the society against
// two recorded OpenAI replies, one per member (no key, no network). The research leaves the third
// fact without a source, and the review says so. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/review-research-with-a-society-check.ts
import { NO_TOOLS_MEMBER_INSTRUCTION } from "@omega/core";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as society, plan, roles } from "./review-research-with-a-society.ts";

const MODEL = "openai:gpt-4o-mini";

export const RESEARCH = [
  "1) SQLite lets one writer at a time change a database file [sqlite.org/lockingv3.html]",
  "2) In WAL mode, readers keep reading while a writer commits [sqlite.org/wal.html]",
  "3) A busy timeout makes a blocked writer wait for the lock instead of failing"
].join("\n");
export const REVIEW = "REVIEW: facts 1 and 2 are supported by their sources; fact 3 cites no source.";

/**
 * A member's system prompt: its subtask, the role it holds and what it was told about tools. Society
 * learning is on by default: Cy finishes nothing in the first wave, scores 0 and is flagged to
 * specialize, so its prompt gains a specialization line.
 */
const memberSystem = (member: string, subtask: string, objective: string, role: (typeof roles)[number], focus?: string) =>
  `You are agent ${member}. Complete subtask ${subtask}: ${objective}. ` +
  `Your role in this society: ${role.name} (${role.description}). ${NO_TOOLS_MEMBER_INSTRUCTION} ` +
  (focus !== undefined ? `Society learning specialization: focus on ${focus}. ` : "") +
  "You cannot ask other members in this run: askMember is off.";

/** Ana's research, then Cy's review, which must be handed the research. */
export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODEL, { id: "01", text: RESEARCH }, {
    system: memberSystem("ana", "research", plan[0]!.objective, roles[0]!),
    tools: []
  }),
  replyExchange(MODEL, { id: "02", text: REVIEW }, {
    system: memberSystem("cy", "review", plan[1]!.objective, roles[1]!, plan[1]!.role),
    tools: [],
    userIncludes: ["Prior completed subtask artifacts:", "3) A busy timeout makes a blocked writer wait"]
  })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => society());
}

if (process.argv[1] === import.meta.filename) await main();
