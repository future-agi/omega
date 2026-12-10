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
  type AgentWorkflow,
  type JsonObject
} from "@omega/core";
import { main } from "./index.js";

// A child with an approval and then a wait; the parent runs it as its `review` step.
const child: AgentWorkflow = {
  id: "review-child",
  name: "Review child",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "sign-off", kind: "approval", config: { approvalId: "ship", reason: "A person signs off." } },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "out", kind: "output", config: { input: { approved: "{{nodes.sign-off.approved}}", reply: "{{nodes.reply.value}}" } } }
  ],
  edges: [
    { id: "a", source: "in", target: "sign-off" },
    { id: "b", source: "sign-off", target: "reply" },
    { id: "c", source: "reply", target: "out" }
  ]
};

const parent: AgentWorkflow = {
  id: "nested-parent",
  name: "Nested parent",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review" } }
  ],
  edges: [
    { id: "input-review", source: "input", target: "review" },
    { id: "review-final", source: "review", target: "final" }
  ]
};

let dir: string;
let stdout: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-workflow-nested-"));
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

describe("omega workflow approvals, approve and resume on a waiting child workflow", () => {
  it("lists the child's approval under its scoped id, approves it, then answers the child's wait", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const run = await new AgentWorkflowRunner({ runtime }).run(parent, { input: "T-1" });
    expect(run.status).toBe("waiting");
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow: parent, input: { input: "T-1" }, run })).id;

    await main(["workflow", "approvals", "--run-store", storePath]);
    expect(stdout).toContain("approval=review/ship");
    expect(stdout).toContain("node=review");

    await main(["workflow", "approve", id, "--approval", "review/ship", "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    let record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("waiting");
    expect((record?.run.output as { waiting: JsonObject }).waiting).toMatchObject({ kind: "wait", resumeKey: "review/customer-reply" });

    await main(["workflow", "resume", id, "--value", "Order A-1042.", "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.run.output).toEqual({ approved: true, reply: "Order A-1042." });
  });
});

describe("omega workflow resume on a wait past its deadline", () => {
  it("applies the wait step's onExpire value when the resume brings no answer", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const expiring: AgentWorkflow = {
      id: "expiring-wait",
      name: "Expiring wait",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "reply", kind: "wait", config: { expiresAfterMs: 10, onExpire: { value: "no reply" } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.reply" } }
      ],
      edges: [
        { id: "a", source: "input", target: "reply" },
        { id: "b", source: "reply", target: "final" }
      ]
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const run = await new AgentWorkflowRunner({ runtime }).run(expiring, { input: "T-2" });
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow: expiring, input: { input: "T-2" }, run })).id;
    await new Promise((resolve) => setTimeout(resolve, 30));

    await main(["workflow", "resume", id, "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("succeeded");
    expect(record?.run.output).toMatchObject({ kind: "wait", expired: true, value: "no reply" });
  });
});

describe("omega workflow resume --value on a map step whose items each wait", () => {
  it("refuses a reply without --resume-key and lists the keys, then answers the one --resume-key names", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const askOne: AgentWorkflow = {
      id: "ask-one",
      name: "Ask one",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "ask", kind: "wait", config: { resumeKey: "reply" } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.ask.value" } }
      ],
      edges: [
        { id: "a", source: "in", target: "ask" },
        { id: "b", source: "ask", target: "out" }
      ]
    };
    const fanOut: AgentWorkflow = {
      id: "ask-each",
      name: "Ask each",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "each", kind: "map", config: { workflow: askOne as unknown as JsonObject, inputFrom: "input.people" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.each" } }
      ],
      edges: [
        { id: "input-each", source: "input", target: "each" },
        { id: "each-final", source: "each", target: "final" }
      ]
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const input = { input: { people: ["Ada", "Lin"] } };
    const run = await new AgentWorkflowRunner({ runtime }).run(fanOut, input);
    expect(run.status).toBe("waiting");
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow: fanOut, input, run })).id;

    await expect(main(["workflow", "resume", id, "--value", "yes", "--run-store", storePath, "--json"]))
      .rejects.toThrow(`Run ${id} is waiting for 2 replies (each[0]/reply, each[1]/reply); pass --resume-key <key> with --value to answer one.`);
    expect((await new FileWorkflowRunStore(storePath).get(id))?.run.checkpoints.at(-1)?.id).toBe(run.checkpoints.at(-1)?.id);

    await main(["workflow", "resume", id, "--resume-key", "each[1]/reply", "--value", "yes", "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("waiting");
    expect((record?.run.output as { waiting: JsonObject }).waiting).toMatchObject({ kind: "wait", resumeKey: "each[0]/reply" });
  });

  it("lists the keys of parallel wait steps the same way", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const parallel: AgentWorkflow = {
      id: "two-waits",
      name: "Two waits",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "left", kind: "wait", config: { resumeKey: "left-reply" } },
        { id: "right", kind: "wait", config: { resumeKey: "right-reply" } },
        { id: "final", kind: "output", config: { input: { left: "{{nodes.left.value}}", right: "{{nodes.right.value}}" } } }
      ],
      edges: [
        { id: "a", source: "input", target: "left" },
        { id: "b", source: "input", target: "right" },
        { id: "c", source: "left", target: "final" },
        { id: "d", source: "right", target: "final" }
      ]
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const run = await new AgentWorkflowRunner({ runtime }).run(parallel, { input: "T-3" });
    expect(run.status).toBe("waiting");
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow: parallel, input: { input: "T-3" }, run })).id;
    await expect(main(["workflow", "resume", id, "--value", "yes", "--run-store", storePath, "--json"]))
      .rejects.toThrow(`Run ${id} is waiting for 2 replies (left-reply, right-reply); pass --resume-key <key> with --value to answer one.`);
  });

  it("answers the one wait step of a run that also waits on an approval, without --resume-key", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const mixed: AgentWorkflow = {
      id: "approval-and-wait",
      name: "Approval and wait",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "sign-off", kind: "approval", config: { approvalId: "ship", reason: "A person signs off." } },
        { id: "ask", kind: "wait", config: { resumeKey: "reply" } },
        { id: "final", kind: "output", config: { input: { approved: "{{nodes.sign-off.approved}}", reply: "{{nodes.ask.value}}" } } }
      ],
      edges: [
        { id: "a", source: "input", target: "sign-off" },
        { id: "b", source: "input", target: "ask" },
        { id: "c", source: "sign-off", target: "final" },
        { id: "d", source: "ask", target: "final" }
      ]
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const run = await new AgentWorkflowRunner({ runtime }).run(mixed, { input: "T-4" });
    expect(run.status).toBe("waiting");
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow: mixed, input: { input: "T-4" }, run })).id;

    await main(["workflow", "resume", id, "--value", "yes", "--run-store", storePath, "--json"]);
    expect(process.exitCode ?? 0).toBe(0);
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(record?.status).toBe("waiting");
    expect(record?.run.steps.filter((step) => step.nodeId === "ask").at(-1)?.output).toMatchObject({ resumed: true, value: "yes" });
    expect((record?.run.output as { waiting: JsonObject }).waiting).toMatchObject({ kind: "approval", approvalId: "ship" });
  });
});
