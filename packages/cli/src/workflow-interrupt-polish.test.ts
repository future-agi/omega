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
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-interrupt-polish-"));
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

// A credential value that begins with a digit (a fake key such as "2bcd…") masked the counts: a whole value "2" is a
// start of it. The counts are numbers the CLI counted; they print as digits, and the credential stays masked.
describe("omega workflow get and list: readable counts and how to answer", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("prints the step and checkpoint counts while a credential value begins with a digit, and still masks the credential", async () => {
    vi.stubEnv("PROBE_API_KEY", "2bcdefgh12345678");
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, { ask: "Refund 40 USD with key 2bcdefgh12345678?" });
    const listed = await list(storePath);
    expect(listed).toContain(`- ${id} waiting workflow=ask steps=2 checkpoints=2 events=0`);
    const shown = (await get(id, storePath)).split("\n");
    expect(shown).toContain("Steps: 2");
    expect(shown).toContain("Checkpoints: 2");
    expect(listed + shown.join("\n")).not.toContain("2bcdefgh12345678");
  });

  // ask_person is defined in this test's code, so the CLI cannot run it: the line points at the resume from code (a run the
  // CLI can resume gets the command, workflow-answer-command.test.ts and workflow-answer-where-cli-can.test.ts).
  it("says how to answer a waiting run whose tool is defined in code: from that code", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, "Refund order A-1?");
    const shown = (await get(id, storePath)).split("\n");
    const at = shown.indexOf("Waiting for an answer to ask:interrupt:0: Refund order A-1?");
    expect(shown[at + 1]).toBe("Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)");
    const listed = (await list(storePath)).split("\n");
    const row = listed.indexOf("  Waiting for an answer to ask:interrupt:0: Refund order A-1?");
    expect(listed[row + 1]).toBe("  Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)");
  });
});
