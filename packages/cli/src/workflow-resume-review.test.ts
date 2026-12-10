import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileWorkflowRunStore, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowInterrupt, type JsonValue
} from "@omega/core";
import { AgentWorkflowRunner, EchoModelProvider, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { main } from "./index.js";

let dir: string;
let stdout: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-interrupt-question-"));
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

async function park(storePath: string, payload: JsonValue): Promise<string> {
  const ask = tool({ name: "ask_person", description: "Ask a person.", inputSchema: { order: "string" }, execute: () => ({ answer: workflowInterrupt(payload) }) });
  const workflow = defineWorkflow({ name: "Ask", steps: [inputStep(), toolStep("ask", ask, { arguments: { order: "A-1" } }), outputStep("final", { inputFrom: "nodes.ask.content" })] });
  const run = await createOmega().runWorkflow(workflow, { order: "A-1" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow: workflow.workflow, input: { input: { order: "A-1" } }, run })).id;
}

async function get(id: string, storePath: string): Promise<string> {
  stdout = "";
  await main(["workflow", "get", id, "--run-store", storePath]);
  return stdout;
}
async function list(storePath: string): Promise<string> {
  stdout = "";
  await main(["workflow", "list", "--run-store", storePath]);
  return stdout;
}

const replyWorkflow: AgentWorkflow = {
  id: "cli-reply", name: "CLI reply", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply", reason: "Waiting for the customer to answer the email." } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};
async function parkReply(storePath: string): Promise<string> {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const result = await new AgentWorkflowRunner({ runtime }).run(replyWorkflow, { input: "T-1" });
  expect(result.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow: replyWorkflow, input: { input: "T-1" }, run: result })).id;
}

describe("omega workflow waiting lines and keys, more cases", () => {
  it("skips a blank question field and reads ask", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, { question: "  ", ask: "Refund A-1?" });
    expect(await get(id, storePath)).toContain("Waiting for an answer to ask:interrupt:0: Refund A-1?\n");
  });

  it("prints an ordinary wait's key without repeating its reason", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkReply(storePath);
    const lines = (await get(id, storePath)).split("\n");
    expect(lines[lines.indexOf("Status: waiting") + 1]).toBe("Waiting for an answer to customer-reply");
  });

  it("takes a wait step's node id as its key, as a resume from code does", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkReply(storePath);
    await expect(main(["workflow", "resume", id, "--resume-key", "reply", "--value", "A-1", "--run-store", storePath, "--json"])).resolves.toBeUndefined();
    expect((await new FileWorkflowRunStore(storePath).get(id))!.status).toBe("succeeded");
  });
});
