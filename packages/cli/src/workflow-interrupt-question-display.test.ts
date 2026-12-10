import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileWorkflowRunStore, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowInterrupt, type JsonValue
} from "@omega/core";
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

describe("omega workflow get and list print a waiting interrupt's question", () => {
  it("prints a string payload after the status line, and under the run in list", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, "Refund order A-1?");
    const shown = await get(id, storePath);
    const lines = shown.split("\n");
    expect(lines[lines.indexOf("Status: waiting") + 1]).toBe("Waiting for an answer to ask:interrupt:0: Refund order A-1?");
    const listed = (await list(storePath)).split("\n");
    const at = listed.findIndex((line) => line.startsWith(`- ${id} waiting`));
    expect(listed[at + 1]).toBe("  Waiting for an answer to ask:interrupt:0: Refund order A-1?");
  });

  it("uses an object's question, else ask", async () => {
    const storePath = path.join(dir, "runs.json");
    const first = await park(storePath, { question: "Which amount?", ask: "ignored" });
    const second = await park(storePath, { ask: "Refund A-1?", other: 1 });
    expect(await get(first, storePath)).toContain("Waiting for an answer to ask:interrupt:0: Which amount?\n");
    expect(await get(second, storePath)).toContain("Waiting for an answer to ask:interrupt:0: Refund A-1?\n");
  });

  it("prints other values as indented JSON with indented continuation lines", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, { amount: 40, items: ["a"] });
    const shown = await get(id, storePath);
    expect(shown).toContain('Waiting for an answer to ask:interrupt:0: {\n    "amount": 40,\n    "items": [\n      "a"\n    ]\n  }\n');
    expect(await list(storePath)).toContain('  Waiting for an answer to ask:interrupt:0: {\n      "amount": 40,');
  });

  it("cuts a long question to 600 characters ending in an ellipsis", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, "x".repeat(700));
    const shown = await get(id, storePath);
    expect(shown).toContain(`ask:interrupt:0: ${"x".repeat(599)}…\n`);
    const line = shown.split("\n").find((text) => text.startsWith("Waiting for an answer to"))!;
    expect(Array.from(line.slice("Waiting for an answer to ask:interrupt:0: ".length))).toHaveLength(600);
  });

  it("keeps terminal escapes out of the question", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, "pay\u001b[31m now\u001b]0;title\u0007");
    const shown = await get(id, storePath);
    expect(shown).toContain("Waiting for an answer to ask:interrupt:0: pay");
    const line = shown.split("\n").find((text) => text.startsWith("Waiting for an answer to"))!;
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
  });

  it("leaves --json output without the text line", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, "Refund order A-1?");
    stdout = "";
    await main(["workflow", "get", id, "--run-store", storePath, "--json"]);
    expect(stdout).not.toContain("Waiting for an answer to");
    expect(() => JSON.parse(stdout)).not.toThrow();
  });
});
