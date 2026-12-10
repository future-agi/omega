import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, EchoModelProvider, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { main } from "./index.js";

const replyWorkflow: AgentWorkflow = {
  id: "cli-key-reply", name: "CLI key reply", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-resume-key-"));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

describe("omega workflow resume with a key no waiting pause has", () => {
  it("refuses before claiming, names the waiting keys, and leaves the run waiting", async () => {
    const storePath = path.join(dir, "runs.json");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const result = await new AgentWorkflowRunner({ runtime }).run(replyWorkflow, { input: "T-1" });
    expect(result.status).toBe("waiting");
    const store = new FileWorkflowRunStore(storePath);
    const id = (await store.save({ workflow: replyWorkflow, input: { input: "T-1" }, run: result })).id;
    const before = (await store.get(id))!;

    await expect(main(["workflow", "resume", id, "--resume-key", "custmer-reply", "--value", "x", "--run-store", storePath, "--json"]))
      .rejects.toThrow(`No pause in run ${id} has key custmer-reply. Waiting keys: customer-reply.`);
    const after = (await store.get(id))!;
    expect(after.status).toBe("waiting");
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(JSON.stringify(after)).not.toContain("omega-cli-resume");
  });
});
