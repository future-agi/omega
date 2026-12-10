// How-to: pause a workflow until a person approves it. An agent drafts release notes, an approval
// step stops the run, and the waiting run is saved where the `omega workflow` commands look. A
// person approves or rejects it from a terminal, and the service publishes only approved releases.
import { appendFile } from "node:fs/promises";
import {
  FileWorkflowRunStore,
  agent,
  agentStep,
  approvalStep,
  createOmega,
  createProviderFromModel,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "@omega/core";

// Step 1: the agent that drafts the notes.
export const writer = agent({
  name: "Release writer",
  instructions: "Write release notes: the version as a heading, then one bullet per change.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});

// Step 2: the workflow: a draft, an approval step, and a branch on the decision.
export const release = defineWorkflow({
  name: "Release",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("draft", writer, { input: "Version {{input.version}}. Changes: {{input.changes}}" }),
    approvalStep("approval", {
      approvalId: "release-approval", // (1)
      reason: "Read the notes, then approve or reject the release.",
      inputFrom: "nodes.draft.content" // (2)
    }),
    decisionStep("publish", {
      input: { action: "publish", version: "{{input.version}}", notes: "{{nodes.draft.content}}" }
    }),
    decisionStep("hold", {
      input: { action: "hold", version: "{{input.version}}", because: "{{nodes.approval.reason}}" }
    }),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "draft"),
    workflowEdge("draft", "approval"),
    workflowEdge("approval", "publish", {
      kind: "branch",
      condition: { path: "output.approved", equals: true } // (3)
    }),
    workflowEdge("approval", "hold", { kind: "fallback" }),
    workflowEdge("publish", "final"),
    workflowEdge("hold", "final")
  ]
});

export type Release = { version: string; changes: string[] };

// Step 3: start a release. The draft runs, the approval step stops the run, and the store keeps it.
export async function startRelease(input: Release, storePath = ".omega/workflow-runs.json") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(release, input); // (1)
  const store = new FileWorkflowRunStore(storePath); // (2)
  return store.save({ workflow: release.workflow, input: { input }, run });
}

// Step 5: act on the finished run. Only a release that took the publish branch is published.
export async function publishIfApproved(runId: string, storePath = ".omega/workflow-runs.json",
  changelog = "CHANGELOG.md") {
  const record = await new FileWorkflowRunStore(storePath).get(runId);
  const output = record?.run.output as { action?: string; notes?: string } | undefined;
  if (record?.status !== "succeeded" || output?.action !== "publish") return false; // (1)
  await appendFile(changelog, `${output.notes}\n\n`);
  return true;
}

export async function main(storePath = ".omega/workflow-runs.json") {
  const waiting = await startRelease(
    { version: "2.4.0", changes: ["Faster cold start", "Fixes the login redirect loop"] },
    storePath
  );
  console.log(`${waiting.status}: ${waiting.id}`);
  return waiting;
}

if (process.argv[1] === import.meta.filename) await main();
