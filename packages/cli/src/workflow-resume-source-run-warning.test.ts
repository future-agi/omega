// A resume whose stored input carries a workflowResumes key that no pause takes: core's warning names the run the user
// resumed (the stored run's id), not only a checkpoint id the user has not seen.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, EchoModelProvider, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { main } from "./index.js";

const replyWorkflow: AgentWorkflow = {
  id: "cli-key-source-run", name: "CLI key source run", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};
const CODE = "OMEGA_WORKFLOW_RESUME_KEY_UNMATCHED";

let dir: string;
let warnings: string[] = [];
const listener = (warning: Error & { code?: string }) => { if (warning.code === CODE) warnings.push(warning.message); };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-resume-source-"));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  process.exitCode = undefined; warnings = []; process.on("warning", listener);
});
afterEach(async () => { process.off("warning", listener); vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

describe("omega workflow resume: the unmatched-key warning names the stored run", () => {
  it("WF-RESUME-WARNING-NAMES-RUN names the stored run's id for a stored key no pause takes", async () => {
    const storePath = path.join(dir, "runs.json");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const input = { input: "T-1", metadata: { workflowResumes: { "stale-key": "x" } } };
    const result = await new AgentWorkflowRunner({ runtime }).run(replyWorkflow, input);
    expect(result.status).toBe("waiting");
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow: replyWorkflow, input, run: result })).id;
    warnings = [];
    await main(["workflow", "resume", id, "--resume-key", "customer-reply", "--value", "ok", "--run-store", storePath, "--json"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(warnings).toEqual([`No pause in run ${id} has key stale-key. Waiting keys: customer-reply.`]);
  });
});
