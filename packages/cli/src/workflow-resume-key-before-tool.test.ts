import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileWorkflowRunStore, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowInterrupt } from "@omega/core";
import { main } from "./index.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-key-before-tool-"));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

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

describe("omega workflow resume checks the key before the tools", () => {
  it("a key no pause has is refused by name, with the waiting keys, before the unavailable-tool check", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await parkInterrupt(storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))!;

    const attempt = main(["workflow", "resume", id, "--resume-key", "refund:interrupt:1", "--value", "yes", "--run-store", storePath, "--json"]);
    await expect(attempt).rejects.toThrow(`No pause in run ${id} has key refund:interrupt:1. Waiting keys: refund:interrupt:0.`);
    const after = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(after.status).toBe("waiting");
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it("a key no pause has is refused by name without --value too", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await parkInterrupt(storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))!;

    await expect(main(["workflow", "resume", id, "--resume-key", "refund", "--run-store", storePath, "--json"]))
      .rejects.toThrow(`No pause in run ${id} has key refund. Waiting keys: refund:interrupt:0.`);
    expect((await new FileWorkflowRunStore(storePath).get(id))!.updatedAt).toBe(before.updatedAt);
  });

  it("the right key with a tool defined in code still gets the unavailable-tool refusal", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await parkInterrupt(storePath);
    const before = (await new FileWorkflowRunStore(storePath).get(id))!;

    await expect(main(["workflow", "resume", id, "--resume-key", "refund:interrupt:0", "--value", "yes", "--run-store", storePath, "--json"]))
      .rejects.toThrow(/^Tool refund_order is not available to the CLI, which cannot run tools defined in your own code\. Run \S+ is still waiting\./);
    const after = (await new FileWorkflowRunStore(storePath).get(id))!;
    expect(after.status).toBe("waiting");
    expect(after.updatedAt).toBe(before.updatedAt);
  });
});
