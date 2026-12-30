// Challenge 1: a release needs two sign-offs, the release manager's and then security's. Either one
// can stop it.
import {
  agentStep,
  approvalStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowEdge,
  workflowRunCheckpoint,
  type JsonObject
} from "@future-agi/omega-core";
import { MODEL, releaseTools, writer, type Release } from "../01-draft-and-wait.ts";
import { runStore, type Decision } from "../02-decide-later.ts";
import { continueRun } from "../03-survive-a-crash.ts";

const byVersion = { arguments: { version: "{{input.version}}" } };
const notes = "nodes.draft.content";
const ifApproved = (from: string, to: string) =>
  workflowEdge(from, to, { kind: "branch", condition: { path: "output.approved", equals: true } });

export const twoKeyRelease = defineWorkflow({
  name: "Two-key release",
  outputNodeId: "result",
  steps: [
    inputStep(),
    agentStep("draft", writer, { input: "Version {{input.version}}. Changes: {{input.changes}}" }),
    approvalStep("sign_off", { approvalId: "release-manager", inputFrom: notes }),
    approvalStep("security", { approvalId: "security", inputFrom: notes }), // (1)
    toolStep("tag", "tag_release", byVersion),
    toolStep("publish", "publish_package", byVersion),
    toolStep("announce", "announce_release", byVersion),
    toolStep("hold", "hold_release", byVersion),
    outputStep("result", { input: { version: "{{input.version}}" } })
  ],
  edges: [
    workflowEdge("input", "draft"),
    workflowEdge("draft", "sign_off"),
    ifApproved("sign_off", "security"),
    workflowEdge("sign_off", "hold", { kind: "fallback" }),
    ifApproved("security", "tag"),
    workflowEdge("security", "hold", { kind: "fallback" }),
    workflowEdge("tag", "publish"),
    workflowEdge("publish", "announce"),
    workflowEdge("announce", "result"),
    workflowEdge("hold", "result")
  ]
});

export async function decideAs(dir: string, runId: string, approvalId: string, decision: Decision) {
  const record = await runStore(dir).get(runId);
  if (record === undefined) throw new Error(`No release run ${runId}.`);
  const earlier = (record.input.metadata?.workflowApprovals ?? {}) as JsonObject;
  const approvals = { ...earlier, [approvalId]: decision }; // (2)
  const input = { ...record.input, metadata: { workflowApprovals: approvals } };
  return continueRun(dir, record, input, workflowRunCheckpoint(record, "latest"));
}

export async function main(dir = ".omega/releases", release: Release = {
  version: "3.0.0",
  changes: ["New sign-in flow"]
}) {
  const tools = releaseTools(dir);
  const app = createOmega({ providers: [createProviderFromModel(MODEL)], tools });
  const run = await app.runWorkflow(twoKeyRelease, release);
  const workflow = twoKeyRelease.workflow;
  const record = await runStore(dir).save({ workflow, input: { input: release }, run });
  const ok = { approved: true, reason: "OK" };
  const managed = await decideAs(dir, record.id, "release-manager", ok);
  console.log(`after the release manager: ${managed.status}`);
  const secured = await decideAs(dir, record.id, "security", ok);
  console.log(`after security: ${secured.status}`);
  return secured;
}

if (process.argv[1] === import.meta.filename) await main();
