// WorkflowEvalRunRecordInput and WorkflowEvalRunRecordFilter: record workflow eval runs against a
// saved suite version, then list them by suite, version, workflow, outcome and count. Every agent
// runs on the echo model.
import {
  InMemoryEvalRegistry,
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  type WorkflowEvalSuite
} from "@omega/core";

const writer = agent({ name: "Writer", instructions: "Draft a reply.", model: "echo" });
const reviewer = agent({ name: "Reviewer", instructions: "Review the draft.", model: "echo" });
const flow = (name: string) =>
  defineWorkflow({
    name,
    steps: [
      inputStep("ticket"),
      agentStep("draft", writer),
      agentStep("review", reviewer),
      outputStep("done")
    ]
  });
const suite: WorkflowEvalSuite = {
  id: "reply-flow",
  judges: [{ kind: "workflow.status" }],
  cases: [{ id: "refund", input: "Refund order A-100." }]
};

export async function main() {
  const registry = new InMemoryEvalRegistry();
  const app = createOmega({ providers: [echoModel()] });
  const suiteRecord = await registry.saveWorkflowSuite({ suite });
  const reply = flow("Reply");
  const fastReply = flow("Fast reply");

  const passing = await registry.recordWorkflowRun({
    suite,
    suiteRecord, // (1)
    workflow: reply.workflow, // (2)
    agents: [writer.spec, reviewer.spec, writer.spec], // (3)
    result: await app.evaluateWorkflow(reply, suite),
    label: "baseline", // (4)
    metadata: { build: "2026.09.25" }
  });
  const failing = await registry.recordWorkflowRun({
    suite, // (5)
    workflow: fastReply.workflow,
    result: await app.evaluateWorkflow(fastReply, suite, { maxSupersteps: 2 }),
    label: "capped"
  });

  const labels = async (filter: Parameters<typeof registry.listWorkflowRuns>[0]) =>
    (await registry.listWorkflowRuns(filter)).map((run) => run.label);
  return {
    passing,
    failing,
    bySuite: await labels({ suiteId: "Reply-Flow" }), // (6)
    byVersion: await labels({ suiteRecordId: suiteRecord.id }),
    byWorkflow: await labels({ workflowId: "fast-reply" }),
    failed: await labels({ passed: false }),
    lastOne: await labels({ suiteId: "reply-flow", limit: 1 }), // (7)
    shorthand: await labels("reply-flow")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
