// Sample `draft-review` (STUDIO-10X §6.5, lane S2-GRAPH): a writer and a critic in a bounded loop, then a branch.
//
//   brief -> write (agent "Write the draft") -> review (agent "Review the draft") -> verdict (tool "Read the verdict")
//   verdict --needs work: back to write, until verdict = "approved", at most 3 passes--> write      (the loop)
//   verdict --once the loop ends--> approved (decision "Approved?")
//   approved --approved--> publish (tool "Publish") -------------------> final
//            --still needs work (3 passes, not approved)--> editor (tool "Hand to an editor") --> final
//
// The critic holds a house style the writer is not shown, so a first draft usually needs work and the map shows the
// loop going round. The critic answers JSON; "Read the verdict" turns that into { verdict, notes, draft } so the loop and
// the branch read a field, never a model's prose (a reply that is not the JSON asked for counts as "needs work", with
// that said in the notes, so the loop still ends within its ceiling). On each pass the writer gets the brief, the last
// draft and the critic's notes: a step's output is its latest pass's. The branch sits after the loop, on the decision,
// because an edge out of the loop's deciding step is taken only once the loop ends (core's bounded loops). Publishing
// and the editor are pretend: nothing is written and nothing leaves this machine. The model is vertex:gemini-3.5-flash
// (house-model.ts); with no Google credentials a turn fails with one sentence saying what to set.

import {
  agent, agentStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge, workflowLoopEdge
} from "@omega/core";
import { HOUSE_MODEL, houseModel } from "./house-model.ts";

/** The most passes through write, review and verdict, the first included. */
export const MAX_PASSES = 3;
export const APPROVED = "approved";
export const NEEDS_WORK = "needs work";

export const WRITER_INSTRUCTIONS = [
  "You write short announcements for Acme, a fictional online shop. You are given a brief, and after a review also your last draft and the reviewer's notes.",
  "With no notes, write a first draft of the announcement from the brief.",
  "With notes, write the next draft: fix every point the notes make and keep what already worked.",
  "Answer with only the announcement: a headline on its own first line, then the body. No preamble, no notes to the reviewer."
].join("\n");

export const CRITIC_INSTRUCTIONS = [
  "You review a draft announcement for Acme, a fictional online shop, against Acme's house style. The writer has not seen the house style.",
  "House style, every point required:",
  "1. The first line is a headline of at most 8 words.",
  "2. The body after the headline is two or three sentences.",
  "3. Any day, date, time or amount in the brief appears in the body exactly as the brief gives it.",
  "4. The last sentence tells the reader what to do next.",
  "5. No exclamation marks.",
  'Answer with only a JSON object and nothing else (no code fence): {"verdict": "approved" or "needs work", "notes": "..."}.',
  'verdict is "approved" only when the draft meets every point. notes names each point the draft misses and how to fix it, in one or two short sentences; empty when approved.'
].join("\n");

export const writer = agent({
  id: "draft-writer",
  name: "Write the draft",
  description: "Writes the announcement, and the next draft from the critic's notes.",
  model: HOUSE_MODEL,
  instructions: WRITER_INSTRUCTIONS,
  memory: false,
  tools: []
});

export const critic = agent({
  id: "draft-critic",
  name: "Review the draft",
  description: "Checks the draft against Acme's house style; approves it or says what to fix.",
  model: HOUSE_MODEL,
  instructions: CRITIC_INSTRUCTIONS,
  memory: false,
  tools: []
});

/** What the critic said, read as a verdict: JSON (a code fence around it is allowed), else "needs work" saying so. */
export function readVerdict(review: unknown, draft: unknown): { verdict: string; notes: string; draft: string } {
  const text = typeof review === "string" ? review : JSON.stringify(review ?? "");
  const body = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const shown = typeof draft === "string" ? draft : JSON.stringify(draft ?? "");
  try {
    const parsed = JSON.parse(body) as { verdict?: unknown; notes?: unknown };
    const said = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
    const notes = typeof parsed.notes === "string" ? parsed.notes.trim() : "";
    if (said === APPROVED) return { verdict: APPROVED, notes, draft: shown };
    return { verdict: NEEDS_WORK, notes: notes === "" ? "The review asked for changes without saying which." : notes, draft: shown };
  } catch {
    return { verdict: NEEDS_WORK, notes: `The review was not the JSON verdict asked for, so the draft goes round again: ${body.slice(0, 120)}`, draft: shown };
  }
}

export const readVerdictTool = tool({
  name: "read_verdict",
  description: "Read the critic's reply as a verdict: approved, or needs work with the notes to fix.",
  inputSchema: { type: "object", properties: { review: {}, draft: {} }, required: ["review"] },
  annotations: { readOnly: true, idempotent: true },
  execute: async (args) => readVerdict(args.review, args.draft)
});

const words = (text: unknown) => typeof text === "string" ? text.split(/\s+/).filter(Boolean).length : 0;
const headline = (text: unknown) => typeof text === "string" ? text.trim().split("\n")[0]!.trim() : "";

export const publishPost = tool({
  name: "publish_post",
  description: "Publish the approved announcement (pretend: nothing is written and nothing leaves this machine).",
  inputSchema: { type: "object", properties: { draft: {} }, required: ["draft"] },
  annotations: { readOnly: false, idempotent: true },
  execute: async (args) => ({ published: true, headline: headline(args.draft), words: words(args.draft), post: String(args.draft ?? "") })
});

export const handToEditor = tool({
  name: "hand_to_editor",
  description: "Hand a draft that still needs work after the last pass to an editor, with the critic's notes (pretend).",
  inputSchema: { type: "object", properties: { draft: {}, notes: {} }, required: ["draft"] },
  annotations: { readOnly: false, idempotent: true },
  execute: async (args) => ({
    published: false, handedTo: "an editor", notes: typeof args.notes === "string" ? args.notes : "", post: String(args.draft ?? "")
  })
});

export const workflow = defineWorkflow({
  id: "draft-review",
  name: "Draft and review",
  description: "Writes an announcement and revises it until the critic approves (at most 3 passes), then publishes it or hands it to an editor.",
  steps: [
    inputStep("brief", { label: "Brief" }),
    agentStep("write", writer, {
      label: "Write the draft",
      input: "Brief:\n{{input.brief}}\n\nYour last draft (empty on the first draft):\n{{nodes.verdict.content.draft}}\n\n" +
        "The reviewer's notes on it (empty on the first draft):\n{{nodes.verdict.content.notes}}"
    }),
    agentStep("review", critic, { label: "Review the draft", input: "Brief:\n{{input.brief}}\n\nDraft:\n{{nodes.write.content}}" }),
    toolStep("verdict", readVerdictTool, { label: "Read the verdict", arguments: { review: "{{nodes.review.content}}", draft: "{{nodes.write.content}}" } }),
    decisionStep("approved", { label: "Approved?" }),
    toolStep("publish", publishPost, { label: "Publish", arguments: { draft: "{{nodes.verdict.content.draft}}" } }),
    toolStep("editor", handToEditor, { label: "Hand to an editor", arguments: { draft: "{{nodes.verdict.content.draft}}", notes: "{{nodes.verdict.content.notes}}" } }),
    outputStep("final", { label: "Result" })
  ],
  edges: [
    workflowEdge("brief", "write"),
    workflowEdge("write", "review"),
    workflowEdge("review", "verdict"),
    // The loop: back to the writer while the verdict is not "approved", at most MAX_PASSES passes.
    workflowLoopEdge("verdict", "write", { id: "revise", label: NEEDS_WORK, until: { path: "output.content.verdict", equals: APPROVED }, maxPasses: MAX_PASSES }),
    // Taken once the loop ends (approved, or out of passes); the decision passes the verdict on to its branches.
    workflowEdge("verdict", "approved", { kind: "fallback", label: "once the loop ends" }),
    workflowEdge("approved", "publish", { kind: "branch", label: APPROVED, condition: { path: "output.content.verdict", equals: APPROVED } }),
    workflowEdge("approved", "editor", { kind: "fallback", label: "still needs work" }),
    workflowEdge("publish", "final"),
    workflowEdge("editor", "final")
  ]
});

/** The app the sample runs on: the house model. Its tool steps carry their own tools; nothing here asks a person. */
export const app = createOmega({ providers: [houseModel()], trace: new InMemoryTraceSink() });
