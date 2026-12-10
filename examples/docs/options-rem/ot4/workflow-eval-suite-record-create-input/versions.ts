// WorkflowEvalSuiteRecordCreateInput and WorkflowEvalSuiteRecordFilter: an eval registry keeps
// versions of a workflow eval suite, and lists them by id, tag and count.
import { InMemoryEvalRegistry, type WorkflowEvalSuite } from "@omega/core";

const statusOnly: WorkflowEvalSuite = {
  id: "reply-flow",
  name: "Reply flow",
  judges: [{ kind: "workflow.status" }],
  cases: [{ id: "refund", input: "Refund order A-100." }]
};
const inOrder: WorkflowEvalSuite = {
  ...statusOnly,
  judges: [
    { kind: "workflow.status" },
    { kind: "workflow.agent.sequence", params: { ids: ["writer", "reviewer"], mode: "exact" } }
  ]
};

export async function main() {
  const registry = new InMemoryEvalRegistry();
  const v1 = await registry.saveWorkflowSuite({
    suite: statusOnly,
    authorId: "qa", // (1)
    tags: ["support", "smoke", "support"],
    metadata: { owner: "support" }
  });
  const unchanged = await registry.saveWorkflowSuite({ suite: statusOnly, tags: ["x"] }); // (2)
  const v2 = await registry.saveWorkflowSuite({ suite: inOrder, tags: ["support"] }); // (3)
  const v3 = await registry.saveWorkflowSuite({ suite: inOrder, forceNewVersion: true }); // (4)
  const eu = await registry.saveWorkflowSuite({ suite: inOrder, suiteId: "Reply Flow/EU" }); // (5)
  const branch = await registry.saveWorkflowSuite({
    suite: statusOnly,
    suiteId: "reply-flow-eu",
    previousVersionId: v1.id // (6)
  });

  return {
    v1, unchanged, v2, v3, eu, branch,
    latest: await registry.latestWorkflowSuite("reply-flow"),
    smoke: await registry.listWorkflowSuites({ tag: "smoke" }), // (7)
    lastTwo: await registry.listWorkflowSuites({ suiteId: "Reply-Flow", limit: 2 }), // (8)
    everyTag: await registry.listWorkflowSuites({ tag: "support", tags: ["smoke"] }),
    shorthand: await registry.listWorkflowSuites("reply-flow-eu") // (9)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
