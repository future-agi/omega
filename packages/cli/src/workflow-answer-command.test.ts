// The "Answer it:" command under a waiting run (review of the first round): it pastes and runs as printed. A key or run
// id outside the shell's literal alphabet is single-quoted, and a run read from another store names that store.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, EchoModelProvider, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { main } from "./index.js";

const waitFor = (resumeKey: string): AgentWorkflow => ({
  id: "answer-command", name: "Answer command", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
});

let dir: string;
let stdout: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-answer-command-"));
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

async function park(storePath: string, resumeKey: string): Promise<string> {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const workflow = waitFor(resumeKey);
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "T-1" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-1" }, run })).id;
}
const answerLine = () => stdout.split("\n").find((line) => line.trimStart().startsWith("Answer it:"));

describe("omega workflow get: the answer command pastes as printed", () => {
  it("WF-ANSWER-QUOTES-KEY single-quotes a key with a space or glob characters", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await park(storePath, "customer reply[1]");
    await main(["workflow", "get", id, "--run-store", storePath]);
    expect(answerLine()).toBe(`Answer it: omega workflow resume ${id} --resume-key 'customer reply[1]' --value <answer> --run-store ${storePath}`);
  });

  it("WF-ANSWER-NAMES-STORE names a store that is not the default, quoted when it needs it", async () => {
    const storePath = path.join(dir, "my runs.json");
    const id = await park(storePath, "customer-reply");
    await main(["workflow", "get", id, "--run-store", storePath]);
    expect(answerLine()).toBe(`Answer it: omega workflow resume ${id} --resume-key customer-reply --value <answer> --run-store '${storePath}'`);
  });
});
