import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  SqliteWorkflowRunStore,
  claimWaitingWorkflowRun,
  workflowRunApprovalRequests,
  workflowRunClaimId,
  type AgentWorkflow
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "./index.js";

const workflow: AgentWorkflow = {
  id: "release-review", name: "Release review", entryNodeIds: ["gate"], outputNodeId: "result",
  nodes: [{ id: "gate", kind: "approval", config: { approvalId: "ship" } }, { id: "result", kind: "output" }],
  edges: [{ id: "done", source: "gate", target: "result" }]
};

let root: string;
let store: SqliteWorkflowRunStore;
let storePath: string;
let previousExitCode: typeof process.exitCode;

beforeEach(async () => {
  previousExitCode = process.exitCode;
  const fixtures = fileURLToPath(new URL("../../../.omega/cli-release-studio-claim", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  root = await mkdtemp(path.join(fixtures, "fixture-"));
  for (const name of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) vi.stubEnv(name, root);
  storePath = path.join(root, "studio.sqlite");
  store = await SqliteWorkflowRunStore.open(storePath);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store?.close();
  await rm(root, { recursive: true, force: true });
});

async function parkClaim(source?: string) {
  const input = { input: "release" };
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(workflow, input);
  const record = await store.save({ workflow, input, run });
  const [gate] = workflowRunApprovalRequests(record);
  expect(gate?.approvalId).toBe("ship");
  const claim = await claimWaitingWorkflowRun(store, record.id, source === undefined ? {} : { source });
  return { record, gate: gate!, claim };
}

const runCli = (...args: string[]) => main(["workflow", ...args, "--provider", "echo", "--run-store", storePath, "--json"]);

const approvalRecovery = "https://docs.futureagi.com/docs/omega/help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim";

it.each([
  { source: "omega-studio", command: "approve", steps: [
    "Confirm the Studio worker exited and Events shows no later workflow.started for the approval attempt.",
    "stop all run-store writers",
    'run the inspection and release commands in "Recover a stuck Studio approval after a worker exit":',
    approvalRecovery,
    "If release reports true, restart Studio and submit the approval again.",
    "give the run, checkpoint and claim IDs to the Studio operator"
  ] },
  { source: "omega-studio-continue", command: "resume", steps: [
    "Studio Continue holds this claim.",
    "the run is paused or interrupted with a saved checkpoint, select Continue.",
    "A successful Continue starts a new attempt under the same run ID.",
    "give the run and claim IDs to the Studio operator",
    "https://docs.futureagi.com/docs/omega/help/known-issues#studio"
  ] },
  { source: "omega-studio-cancel", command: "approve", steps: [
    "Studio Cancel holds this claim.",
    "An interrupt shows status cancelled; a completed rollback makes GET /studio/v1/runs/<runId> return 404.",
    "retry POST /studio/v1/runs/<runId>/cancel?action=<original-action> (interrupt or rollback).",
    "give the run and claim IDs to the Studio operator",
    "https://docs.futureagi.com/docs/omega/deploy/run-api#cancel-a-run"
  ] },
  ...["omega-studio-decision-update", "omega-studio-kept-pause-unscoped"].map(source => ({
    source, command: "resume", steps: ["Give the run and claim IDs to the Studio operator to verify ownership."]
  }))
])("refuses $command on a claim held by $source and gives recovery guidance for its source", async ({ source, command, steps }) => {
  const { record, gate, claim } = await parkClaim(source);
  const approval = command === "approve" ? ["--approval", gate.id] : [];

  for (const flags of [["--release-claim"], []]) {
    const message = await runCli(command, record.id, ...approval, ...flags).then(
      () => { throw new Error("Expected the CLI to refuse the claim"); },
      (error: unknown) => (error as Error).message
    );
    expect(message).toContain(flags.length > 0 ? "has a claim the CLI cannot release" : "already being resumed by another caller");
    expect(message).toContain(`Claimed ${claim.claimId} by ${source}`);
    let cursor = 0;
    for (const step of steps) {
      expect(message.slice(cursor)).toContain(step);
      cursor = message.indexOf(step, cursor) + step.length;
    }
    if (source !== "omega-studio") {
      expect(message).not.toContain(approvalRecovery);
      expect(message).not.toContain("release commands");
      expect(message).not.toContain("submit the approval again");
    } else {
      expect(message).not.toContain("select Continue");
    }
  }

  const stored = await store.get(record.id);
  expect(workflowRunClaimId(stored)).toBe(claim.claimId);
  expect(stored?.run).toEqual(record.run);
  expect(workflowRunApprovalRequests(stored!).map(request => request.id)).toEqual([gate.id]);
});

it.each(["external-caller", undefined])("does not release a claim without a CLI owner (%s)", async (source) => {
  const { record, gate, claim } = await parkClaim(source);

  await expect(runCli("approve", record.id, "--approval", gate.id, "--release-claim"))
    .rejects.toThrow(/--release-claim only releases claims from CLI approve or resume/);

  expect(workflowRunClaimId(await store.get(record.id))).toBe(claim.claimId);
});
