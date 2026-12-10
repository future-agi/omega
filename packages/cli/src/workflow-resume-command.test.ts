import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  claimWaitingWorkflowRun,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowInterrupt,
  type AgentWorkflow,
  type JsonObject
} from "@omega/core";
import { main } from "./index.js";

const replyWorkflow: AgentWorkflow = {
  id: "cli-reply",
  name: "CLI reply",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [
    { id: "input-reply", source: "input", target: "reply" },
    { id: "reply-final", source: "reply", target: "final" }
  ]
};

const approvalWorkflow: AgentWorkflow = {
  id: "cli-approval",
  name: "CLI approval",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
};

// Two waits in a row: a resume read while the run sat at the first must not replay the steps between them.
const twoWaitWorkflow: AgentWorkflow = {
  id: "cli-two-waits",
  name: "CLI two waits",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "receipt", kind: "wait", config: { resumeKey: "receipt" } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}", receipt: "{{nodes.receipt.value}}" } } }
  ],
  edges: [
    { id: "input-reply", source: "input", target: "reply" },
    { id: "reply-receipt", source: "reply", target: "receipt" },
    { id: "receipt-final", source: "receipt", target: "final" }
  ]
};

const twoApprovalWorkflow: AgentWorkflow = {
  id: "cli-two-approvals",
  name: "CLI two approvals",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "refund", kind: "approval", config: { approvalId: "refund" } },
    { id: "close", kind: "approval", config: { approvalId: "close" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.close" } }
  ],
  edges: [
    { id: "input-refund", source: "input", target: "refund" },
    { id: "refund-close", source: "refund", target: "close" },
    { id: "close-final", source: "close", target: "final" }
  ]
};

let dir: string;
let stdout: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-workflow-resume-"));
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function park(workflow: AgentWorkflow, storePath: string): Promise<string> {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "T-1" });
  expect(run.status).toBe("waiting");
  const record = await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-1" }, run });
  return record.id;
}

describe("omega workflow resume --value", () => {
  it("answers the wait step the run is parked on and finishes the run", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);

    await main(["workflow", "resume", id, "--value", "A-1042", "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.run.output).toEqual({ order: "A-1042" });
  });

  it("takes --value-json and --resume-key", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);

    await main(["workflow", "resume", id, "--resume-key", "customer-reply", "--value-json", "{\"order\":7731}", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.run.output).toEqual({ order: { order: 7731 } });
  });

  it("refuses to resume a run another caller has claimed, before any step runs", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);
    await claimWaitingWorkflowRun(new FileWorkflowRunStore(storePath), id, { source: "email" });

    await expect(main(["workflow", "resume", id, "--value", "A-2077", "--run-store", storePath, "--json"]))
      .rejects.toThrow(`Workflow run ${id} is already being resumed by another caller.`);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("waiting");
  });
});

describe("a resume or approval read before the run moved on to a later wait", () => {
  it("resume: refused before any step runs, and the stored run is left as the first resume saved it", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(twoWaitWorkflow, storePath);
    const stale = (await new FileWorkflowRunStore(storePath).get(id))!;
    await main(["workflow", "resume", id, "--value", "A-1042", "--run-store", storePath, "--json"]);
    const moved = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(moved.status).toBe("waiting");
    expect(moved.run.checkpoints.at(-1)?.id).not.toBe(stale.run.checkpoints.at(-1)?.id);

    // A second delivery of the same reply read the run while it was still at the first wait.
    vi.spyOn(FileWorkflowRunStore.prototype, "get").mockResolvedValueOnce(stale);
    const resume = vi.spyOn(AgentWorkflowRunner.prototype, "resume");
    await expect(main(["workflow", "resume", id, "--value", "A-1042", "--run-store", storePath, "--json"]))
      .rejects.toThrow(`Workflow run ${id} has advanced to another checkpoint; reload it before resuming.`);
    expect(resume).not.toHaveBeenCalled();
    vi.mocked(FileWorkflowRunStore.prototype.get).mockRestore();
    const after = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(after.updatedAt).toBe(moved.updatedAt);
    expect(after.run.checkpoints.at(-1)?.id).toBe(moved.run.checkpoints.at(-1)?.id);

    // Read fresh, the run takes the second reply and finishes.
    await main(["workflow", "resume", id, "--value", "R-9", "--run-store", storePath, "--json"]);
    const done = await new FileWorkflowRunStore(storePath).get(id);
    expect(done?.status).toBe("succeeded");
    expect(done?.run.output).toEqual({ order: "A-1042", receipt: "R-9" });
  });

  it("resume --checkpoint <earlier id> on a fresh read still resumes from that checkpoint, as asked", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(twoWaitWorkflow, storePath);
    const first = (await new FileWorkflowRunStore(storePath).get(id))!.run.checkpoints.at(-1)!.id;
    await main(["workflow", "resume", id, "--value", "A-1042", "--run-store", storePath, "--json"]);

    await main(["workflow", "resume", id, "--checkpoint", first, "--resume-key", "customer-reply", "--value", "B-7", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("waiting");
    expect(record?.input.metadata?.workflowResumes).toEqual({ "customer-reply": "B-7" });
  });

  it("approve: a decision read at the first approval is refused once the run waits on the second", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(twoApprovalWorkflow, storePath);
    const stale = (await new FileWorkflowRunStore(storePath).get(id))!;
    await main(["workflow", "approve", id, "--approval", "refund", "--run-store", storePath, "--json"]);
    const moved = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(moved.status).toBe("waiting");

    // Opening the store runs the expiry sweep, which lists the waiting runs first; this run has no deadline, so it marks nothing.
    vi.spyOn(FileWorkflowRunStore.prototype, "list").mockResolvedValueOnce([]).mockResolvedValueOnce([stale]);
    vi.spyOn(FileWorkflowRunStore.prototype, "get").mockResolvedValueOnce(stale);
    const resume = vi.spyOn(AgentWorkflowRunner.prototype, "resume");
    await expect(main(["workflow", "approve", id, "--approval", "refund", "--run-store", storePath, "--json"]))
      .rejects.toThrow("has advanced to another checkpoint");
    expect(resume).not.toHaveBeenCalled();
    vi.mocked(FileWorkflowRunStore.prototype.get).mockRestore();
    vi.mocked(FileWorkflowRunStore.prototype.list).mockRestore();
    expect((await new FileWorkflowRunStore(storePath).get(id))?.updatedAt).toBe(moved.updatedAt);
  });
});

describe("omega workflow approve --approver", () => {
  it("records who decided on the decision, the node output and the continuation", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(approvalWorkflow, storePath);
    // --approver picks one of the CLI user's own identities (KI #50): OMEGA_APPROVER here.
    vi.stubEnv("OMEGA_APPROVER", "release-manager");

    await main(["workflow", "approve", id, "--approval", "ship", "--approver", "release-manager", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    // Exact, apart from the OS user KI #50 keeps beside approvedBy when it is another name (the rig's own account).
    const approvals = record?.input.metadata?.workflowApprovals as Record<string, JsonObject> | undefined;
    expect(Object.keys(approvals ?? {})).toEqual(["ship"]);
    const { metadata: decisionMetadata, ...decision } = approvals?.ship ?? ({} as JsonObject);
    expect(decision).toEqual({ approved: true, reason: "Approved from omega workflow approve.", approvedBy: "release-manager" });
    expect(decisionMetadata === undefined || Object.keys(decisionMetadata as JsonObject).join() === "osUser").toBe(true);
    expect(record?.metadata).toMatchObject({ approvalId: "ship", approved: true, approvedBy: "release-manager" });
    expect(record?.run.output).toMatchObject({ kind: "approval", approved: true, approvedBy: "release-manager" });
  });

  it("refuses a second decision on a run that is already claimed", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(approvalWorkflow, storePath);
    await claimWaitingWorkflowRun(new FileWorkflowRunStore(storePath), id);

    await expect(main(["workflow", "approve", id, "--approval", "ship", "--run-store", storePath]))
      .rejects.toThrow("is already being resumed by another caller");
  });
});

// A killed `omega workflow approve` or `resume` (Ctrl-C, SIGKILL, out of memory) never releases its
// claim. Claiming directly, with nothing to release it, stands in for that dead process.
describe("a claim left behind by an interrupted approve or resume", () => {
  it("resume names the claim and --release-claim, then --release-claim clears it and the reply lands", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);
    const leftover = await claimWaitingWorkflowRun(new FileWorkflowRunStore(storePath), id, { source: "omega-cli-resume" });

    await expect(main(["workflow", "resume", id, "--value", "A-1042", "--run-store", storePath, "--json"]))
      .rejects.toThrow(new RegExp(`already being resumed by another caller\\. Claimed ${leftover.claimId} by omega-cli-resume at .*--release-claim`));

    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    });
    await main(["workflow", "resume", id, "--value", "A-1042", "--release-claim", "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(stderr).toContain(`Released the claim on workflow run ${id}: ${leftover.claimId} by omega-cli-resume`);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.run.output).toEqual({ order: "A-1042" });
    expect(record?.metadata?.workflowRunClaim).toBeUndefined();
  });

  it("approvals shows the claim; approve --release-claim clears it and records the decision", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(approvalWorkflow, storePath);
    const leftover = await claimWaitingWorkflowRun(new FileWorkflowRunStore(storePath), id, { source: "omega-cli-approval" });

    await main(["workflow", "approvals", "--run-store", storePath, "--json"]);
    const queue = JSON.parse(stdout) as { approvals: Array<{ runId: string; approvalId: string; claim?: { claimId: string; source: string } }> };
    expect(queue.approvals).toEqual([
      expect.objectContaining({ runId: id, approvalId: "ship", claim: expect.objectContaining({ claimId: leftover.claimId, source: "omega-cli-approval" }) })
    ]);
    stdout = "";
    await main(["workflow", "approvals", "--run-store", storePath]);
    expect(stdout).toContain(`Claimed ${leftover.claimId} by omega-cli-approval`);
    expect(stdout).toContain("--release-claim");

    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("OMEGA_APPROVER", "release-manager");
    await main(["workflow", "approve", id, "--approval", "ship", "--approver", "release-manager", "--release-claim", "--run-store", storePath, "--json"]);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.metadata).toMatchObject({ approvalId: "ship", approved: true, approvedBy: "release-manager" });
    expect(record?.metadata?.workflowRunClaim).toBeUndefined();
  });

  it("--release-claim on a run with no claim changes nothing and resumes as usual", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await main(["workflow", "resume", id, "--value", "A-7", "--release-claim", "--run-store", storePath, "--json"]);
    expect(stderr).not.toHaveBeenCalled();
    expect((await new FileWorkflowRunStore(storePath).get(id))?.status).toBe("succeeded");
  });
});

describe("omega workflow resume of a run paused by workflowInterrupt()", () => {
  // The tool lives in the caller's own code, so the CLI's registry does not have it.
  async function parkInterrupt(storePath: string): Promise<string> {
    const refundOrder = tool({
      name: "refund_order", description: "Refund an order once a person says yes.", inputSchema: { order: "string", amount: "number" },
      execute: ({ order }: { order: string }) => ({ refunded: workflowInterrupt({ ask: `Refund ${order}?` }) === "yes" })
    });
    const refund = defineWorkflow({
      name: "Refund with a check",
      steps: [inputStep(), toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }), outputStep("final", { inputFrom: "nodes.refund.content" })]
    });
    const run = await createOmega().runWorkflow(refund, { order: "A-1042" });
    expect(run.status).toBe("waiting");
    return (await new FileWorkflowRunStore(storePath).save({ workflow: refund.workflow, input: { input: { order: "A-1042" } }, run })).id;
  }

  it("refuses before any step runs, names the tool and the SDK way out, and leaves the run waiting", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await parkInterrupt(storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))!;

    await expect(main(["workflow", "resume", id, "--value", "yes", "--run-store", storePath, "--json"]))
      .rejects.toThrow(/Tool refund_order is not available to the CLI.*still waiting.*AgentWorkflowRunner\.resume/s);
    const after = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(after.status).toBe("waiting");
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it("a second attempt gets the same specific refusal, not the usage line", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await parkInterrupt(storePath);
    const attempt = () => main(["workflow", "resume", id, "--resume-key", "refund:interrupt:0", "--value", "yes", "--run-store", storePath, "--json"]);
    await expect(attempt()).rejects.toThrow("Tool refund_order is not available to the CLI");
    await expect(attempt()).rejects.toThrow("Tool refund_order is not available to the CLI");
    expect((await new FileWorkflowRunStore(storePath).get(id))?.status).toBe("waiting");
  });
});
