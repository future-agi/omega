// The line under a waiting run that says how to answer it names a command only where that command can answer: a run
// whose tool step uses a tool defined in your own code is refused by `omega workflow resume` (the CLI cannot run that
// tool), so get and list point at the resume from code instead.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner, EchoModelProvider, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, createOmega, defineWorkflow, inputStep,
  outputStep, tool, toolStep, workflowInterrupt, type AgentWorkflow
} from "@omega/core";
import { main } from "./index.js";

const FROM_CODE = "Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)";

let dir: string;
let stdout: string;
let stderr: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-answer-where-"));
  stdout = ""; stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

/** The docs' tool-step sample: a tool defined in code pauses with workflowInterrupt. */
async function parkCodeTool(storePath: string): Promise<string> {
  const refundOrder = tool({ name: "refund_order", description: "Refund an order once a person says yes.", inputSchema: { order: "string", amount: "number" },
    execute: ({ order, amount }: { order: string; amount: number }) => ({ answer: workflowInterrupt({ ask: `Refund ${amount} USD for ${order}?` }) }) });
  const refund = defineWorkflow({ name: "Refund with a check", steps: [inputStep(), toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
    outputStep("final", { inputFrom: "nodes.refund.content" })] });
  const run = await createOmega({ tools: [refundOrder] }).runWorkflow(refund, { order: "A-1042" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow: refund.workflow, input: { input: { order: "A-1042" } }, run })).id;
}

/** An ordinary wait step: the CLI can resume it. */
async function parkWait(storePath: string): Promise<string> {
  const workflow: AgentWorkflow = {
    id: "reply", name: "Reply", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } }, { id: "final", kind: "output", config: { input: { text: "{{nodes.reply.value}}" } } }],
    edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
  };
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) }) }).run(workflow, { input: "T-1" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-1" }, run })).id;
}

async function cli(args: string[]): Promise<{ readonly out: string[]; readonly code: number }> {
  stdout = ""; stderr = ""; process.exitCode = undefined;
  let code: number;
  try { const returned = await main(args); code = typeof returned === "number" ? returned : Number(process.exitCode ?? 0); } catch { code = 1; }
  return { out: stdout.split("\n"), code };
}

describe("omega workflow get and list: the answer line names what can answer the run", () => {
  it("WF-ANSWER-FROM-CODE points a run whose tool the CLI cannot run at the resume from code, in get and list", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkCodeTool(storePath);
    const shown = await cli(["workflow", "get", id, "--run-store", storePath]);
    const at = shown.out.indexOf("Waiting for an answer to refund:interrupt:0: Refund 40 USD for A-1042?");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(shown.out[at + 1]).toBe(FROM_CODE);
    expect(shown.out.join("\n")).not.toContain("Answer it: omega workflow resume");
    const listed = await cli(["workflow", "list", "--run-store", storePath]);
    const row = listed.out.indexOf("  Waiting for an answer to refund:interrupt:0: Refund 40 USD for A-1042?");
    expect(row).toBeGreaterThanOrEqual(0);
    expect(listed.out[row + 1]).toBe(`  ${FROM_CODE}`);
    expect(listed.out.join("\n")).not.toContain("Answer it: omega workflow resume");
  });

  it("WF-ANSWER-REFUSAL-AGREES: the printed resume command is the one that the resume refuses for that run", async () => {
    // Guard: the command get would have printed for the code-tool run exits 1 and names the tool; the run stays waiting.
    const storePath = path.join(dir, "runs.json");
    const id = await parkCodeTool(storePath);
    const resumed = await cli(["workflow", "resume", id, "--resume-key", "refund:interrupt:0", "--value", "yes", "--run-store", storePath]);
    expect(resumed.code).not.toBe(0);
    expect((await new FileWorkflowRunStore(storePath).get(id))?.status).toBe("waiting");
  });

  it("WF-ANSWER-CLI-WHERE-IT-CAN keeps the resume command for a run the CLI can resume (a wait step)", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkWait(storePath);
    const shown = await cli(["workflow", "get", id, "--run-store", storePath]);
    expect(shown.out).toContain(`Answer it: omega workflow resume ${id} --resume-key customer-reply --value <answer> --run-store ${storePath}`);
    expect(shown.out.join("\n")).not.toContain("Answer it from your code");
  });
});
