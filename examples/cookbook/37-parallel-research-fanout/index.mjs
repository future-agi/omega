/**
 * Cookbook 37: parallel research fan-out. Two researcher agents and a fact lookup run side by side,
 * then one join step merges what they found into a brief.
 *
 * The workflow fans out from its input to three branches that run in the same superstep: an
 * advocate agent, a skeptic agent and a lookup tool. The join step waits for all three, then gets
 * their outputs as one `{ inputs: [...] }` object, in edge order. The join is a plain tool, not a
 * third agent, so a live run usually makes two model calls (six at most: see the README).
 *
 * If a branch still fails after its retry, the other branches finish anyway and the run ends
 * `failed` with a checkpoint. `resumeFailedResearch` continues from that checkpoint and re-runs only
 * what did not finish, so the two agents are not called again.
 *
 * Keyless by default (a scripted model plays both researchers). With OMEGA_LIVE_VERTEX=1 the two
 * researchers run on Gemini through Vertex AI: usually two model calls, six at most.
 *
 *     node examples/cookbook/37-parallel-research-fanout/index.mjs
 */
import { AgentWorkflowRunner, agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const QUESTION = "Should our background job queue move from Redis to SQLite?";

// 1. Two researchers with opposite briefs, on one shared model. tools: [] offers them no tools (see Limits).
export const ADVOCATE_INSTRUCTIONS =
  "You argue FOR the proposal in the question. Give the two strongest reasons, in at most three sentences.";
export const SKEPTIC_INSTRUCTIONS =
  "You argue AGAINST the proposal in the question. Give the two strongest risks, in at most three sentences.";

export function createResearchers(model) {
  return {
    advocate: agent({ id: "advocate", name: "Advocate", instructions: ADVOCATE_INSTRUCTIONS, model: model.id, tools: [] }),
    skeptic: agent({ id: "skeptic", name: "Skeptic", instructions: SKEPTIC_INSTRUCTIONS, model: model.id, tools: [] })
  };
}

// 2. Two plain tools: a lookup over a local fact sheet (the third branch), and the join.
const FACT_SHEET = [
  { topic: "sqlite", fact: "SQLite allows one write transaction at a time per database file." },
  { topic: "sqlite", fact: "In WAL mode, SQLite readers keep reading while a writer commits." },
  { topic: "redis", fact: "Redis holds its dataset in memory and persists it with snapshots or an append-only file." },
  { topic: "postgres", fact: "Postgres supports SELECT ... FOR UPDATE SKIP LOCKED for queue-style claims." }
];

export const lookupFacts = tool({
  name: "lookup_facts",
  description: "Facts from the team's fact sheet about the technologies a question mentions.",
  inputSchema: { question: "string" },
  execute: ({ question }) => {
    const text = question.toLowerCase();
    return { facts: FACT_SHEET.filter((entry) => text.includes(entry.topic)).map((entry) => entry.fact) };
  }
});

// The join gets no `arguments`, so the runtime passes the node's input as is: { inputs: [...] },
// one entry per finished branch, in the order of the edges into the join. An agent branch arrives
// as its run output ({ agentId, content, ... }); a tool branch as its result ({ name, ok, content }).
export const compileBrief = tool({
  name: "compile_brief",
  description: "Merge the researchers' findings and the facts into one brief.",
  inputSchema: { inputs: { type: "array", items: { type: "object" } } },
  execute: ({ inputs }) => ({
    for: inputs.find((branch) => branch.agentId === "advocate")?.content ?? null,
    against: inputs.find((branch) => branch.agentId === "skeptic")?.content ?? null,
    facts: inputs.find((branch) => branch.name === "lookup_facts")?.content?.facts ?? []
  })
});

// 3. The graph. Three edges leave `input`, so its three targets become ready together and run in
//    one superstep. Three edges enter `brief`, so it runs only once all three have finished.
export function createResearchWorkflow({ advocate, skeptic }) {
  return defineWorkflow({
    id: "research-fanout",
    name: "Parallel research brief",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("advocate", advocate),
      agentStep("skeptic", skeptic),
      toolStep("facts", lookupFacts, { arguments: { question: "{{input}}" }, retry: { maxAttempts: 2, backoffMs: 50 } }),
      toolStep("brief", compileBrief),
      outputStep("final", { inputFrom: "nodes.brief.content" })
    ],
    edges: [
      workflowEdge("input", "advocate"),
      workflowEdge("input", "skeptic"),
      workflowEdge("input", "facts"),
      workflowEdge("advocate", "brief"),
      workflowEdge("skeptic", "brief"),
      workflowEdge("facts", "brief"),
      workflowEdge("brief", "final")
    ]
  });
}

// 4. The scripted model. Both researchers call the same provider at the same time, so each turn
//    reads the system prompt to know which researcher is asking, instead of relying on call order.
export const SCRIPTED_ANSWERS = {
  [ADVOCATE_INSTRUCTIONS]: "For: SQLite removes a server to run, and the queue's rows survive restarts on local disk.",
  [SKEPTIC_INSTRUCTIONS]: "Against: SQLite takes one writer at a time, so many workers claiming jobs will queue on the lock."
};

function answerAsResearcher(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const instructions = Object.keys(SCRIPTED_ANSWERS).find((text) => system.startsWith(text));
  if (instructions === undefined) throw new Error(`No scripted answer for system prompt: ${system.slice(0, 60)}`);
  return { content: SCRIPTED_ANSWERS[instructions] };
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-research", turns: [answerAsResearcher, answerAsResearcher] }, maxCalls: 6 });
}

// 5. Run it. maxTurns: 1 bounds a researcher that asks for a tool anyway: three calls (see Limits).
//    `onEvent` receives the workflow's events as they happen; here it records each superstep's nodes.
export async function runResearch({ model = createModel(), question = QUESTION, onEvent } = {}) {
  const researchers = createResearchers(model);
  const flow = createResearchWorkflow(researchers);
  const app = createOmega({ providers: [model], maxTurns: 1 });
  const supersteps = [];
  const run = await app.runWorkflow(flow, question, {
    onEvent: async (event) => {
      if (event.kind === "workflow.superstep.started") supersteps.push([...event.currentNodeIds]);
      await onEvent?.(event);
    }
  });
  return { run, supersteps, app, flow, researchers };
}

// 6. After a failed run: continue from its `failed` checkpoint. Completed branches keep their
//    outputs; only the nodes that were scheduled but never finished run again, then the rest.
export async function resumeFailedResearch({ app, flow, researchers, failed, question = QUESTION }) {
  const failedCheckpoint = failed.checkpoints.at(-1);
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [researchers.advocate.spec, researchers.skeptic.spec] });
  return runner.resume(flow.workflow, { input: question }, {
    checkpoint: failedCheckpoint,
    previousSteps: failed.steps,
    previousCheckpoints: failed.checkpoints
  });
}

if (isMain(import.meta.url)) {
  const { run, supersteps } = await runResearch();
  supersteps.forEach((nodes, index) => console.log(`superstep ${index}: ${nodes.join(", ")}`));
  console.log("status:", run.status);
  if (run.status !== "succeeded") {
    const failed = run.steps.filter((step) => step.status === "failed");
    for (const step of failed) console.error(`failed step ${step.nodeId}: ${step.error}`);
    if (failed.length === 0) console.error("output:", JSON.stringify(run.output));
    process.exit(1);
  }
  console.log("for:", run.output.for);
  console.log("against:", run.output.against);
  for (const fact of run.output.facts) console.log("fact:", fact);
}
