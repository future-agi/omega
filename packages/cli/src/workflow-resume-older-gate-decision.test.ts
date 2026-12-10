import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  workflowRunApprovalRequests,
  type AgentWorkflow
} from "@omega/core";
import { main } from "./index.js";

const workflow: AgentWorkflow = {
  id: "cli-replay-review",
  name: "CLI replay review",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "approval", config: { approvalId: "ship" } },
    { id: "close", kind: "approval", config: { approvalId: "close" } },
    { id: "final", kind: "output" }
  ],
  edges: [
    { id: "input-review", source: "input", target: "review" },
    { id: "review-close", source: "review", target: "close" },
    { id: "close-final", source: "close", target: "final" }
  ]
};

let dir: string;
let stdout: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-replay-review-"));
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function park() {
  const storePath = path.join(dir, "runs.json");
  const store = new FileWorkflowRunStore(storePath);
  const input = { input: { order: "A-1042" } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, input);
  const record = await store.save({ workflow, input, run });
  expect(record.status).toBe("waiting");
  const [first] = workflowRunApprovalRequests(record);
  expect(first?.approvalId).toBe("ship");
  const read = async () => (await store.get(record.id))!;
  const invoke = async (cmd: "approve" | "resume", ...flags: string[]) => {
    stdout = "";
    await main(["workflow", cmd, record.id, "--run-store", storePath, "--provider", "echo", ...flags]);
    expect(process.exitCode ?? 0).toBe(0);
  };
  return { store, record, first: first!, read, invoke };
}

it.each(["waiting gate", "checkpoint before the gate"] as const)("asks for a fresh decision on replay from the %s", async (target) => {
  const { record, first, invoke, read } = await park();
  const checkpoint = target === "waiting gate" ? first.checkpointId : record.run.checkpoints[0]!.id;
  if (target === "checkpoint before the gate") expect(checkpoint).not.toBe(first.checkpointId);

  await invoke("approve", "--approval", first.id, "--reason", "First review");
  expect(workflowRunApprovalRequests(await read()).map((request) => request.approvalId)).toEqual(["close"]);

  await invoke("resume", "--checkpoint", checkpoint, ...(target === "waiting gate" ? [] : ["--json"]));
  const requests = workflowRunApprovalRequests(await read());
  expect(requests.map((request) => request.approvalId)).toEqual(["ship"]);
  const [fresh] = requests;
  expect(fresh!.id).not.toBe(first.id);
  if (target === "waiting gate") {
    expect(stdout).toContain("Waiting for approval ship at node review.");
    expect(stdout).toContain(`--approval ${fresh!.id}`);
  } else {
    expect(JSON.parse(stdout)).toMatchObject({ run: { status: "waiting", output: { waiting: { kind: "approval", approvalId: "ship" } } } });
  }
  await invoke("approve", "--reason", "Fresh review");
  expect(workflowRunApprovalRequests(await read()).map((request) => request.approvalId)).toEqual(["close"]);
});

it("does not apply a decision issued for a later attempt of the same gate", async () => {
  const { first, invoke, read } = await park();
  await invoke("resume", "--checkpoint", "latest");
  const [second] = workflowRunApprovalRequests(await read());
  expect(second).toMatchObject({ nodeId: first.nodeId, approvalId: first.approvalId, input: first.input });
  expect(second!.checkpointId).not.toBe(first.checkpointId);
  expect(second!.id).not.toBe(first.id);

  await invoke("approve", "--approval", second!.id, "--reason", "Second attempt only");
  expect(workflowRunApprovalRequests(await read()).map((request) => request.approvalId)).toEqual(["close"]);

  await invoke("resume", "--checkpoint", first.checkpointId);
  expect(workflowRunApprovalRequests(await read()).map((request) => request.approvalId)).toEqual(["ship"]);
});

it("takes a stored decision bound to the active gate once, not on the next resume", async () => {
  const { store, record, first, invoke, read } = await park();
  await store.save({
    ...record,
    input: { ...record.input, metadata: { workflowApprovals: { [first.id]: { approved: true } } } }
  });

  await invoke("resume", "--checkpoint", first.checkpointId);
  const continued = await read();
  expect(workflowRunApprovalRequests(continued).map((request) => request.approvalId)).toEqual(["close"]);
  expect(continued.input.metadata?.workflowApprovals).toBeUndefined();

  await invoke("resume");
  expect(workflowRunApprovalRequests(await read()).map((request) => request.approvalId)).toEqual(["close"]);
});
