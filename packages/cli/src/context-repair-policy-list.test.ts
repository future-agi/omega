import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { contextCommand, type ContextCommandIo } from "./context-command.js";

// GATE-RW-202 / QA-0294: the filtered application list must carry the same policy patch
// `repair-policy-get` returns, so an operator auditing "what was applied" does not have to
// re-fetch every application by id to read the patch that was written.
describe("context repair-policy-list policy patches", () => {
  it("returns the full policy patch on filtered rows, matching repair-policy-get", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-context-repair-policy-list-"));
    const contextStore = path.join(tmp, "contexts.json");
    const memoryStore = path.join(tmp, "memory.json");
    const applicationStore = path.join(tmp, "context-repair-policies.json");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_repair_policy_list",
        name: "Repair Policy List Agent",
        instructions: "Answer from memory.",
        model: "echo",
        // Include the now-accounted answer instructions; this fixture tests successful application.
        memory: { enabled: true, scopes: ["workspace"], topK: 5, contextBudget: 1500 }
      }, null, 2)}\n`, "utf8");
      const memory = new FileMemoryStore(memoryStore);
      await memory.put({
        scope: "workspace",
        workspaceId: "ws_repair_policy_list",
        agentId: "agent_repair_policy_list",
        kind: "procedural",
        content: "Capture context versions before releases.",
        tags: ["release"],
        importance: 0.8
      });
      const before = await captureContext(specPath, contextStore, memoryStore, "What should happen before releases?", "baseline");
      await memory.put({
        scope: "workspace",
        workspaceId: "ws_repair_policy_list",
        agentId: "agent_repair_policy_list",
        kind: "procedural",
        content: "Diff context versions before rollout.",
        tags: ["release"],
        importance: 0.9
      });
      const after = await captureContext(specPath, contextStore, memoryStore, "What should happen before rollout?", "candidate");

      const plan = await runContextCommand([
        "repair-optimize",
        "--store", contextStore,
        "--memory-store", memoryStore,
        "--before", before.context.id,
        "--after", after.context.id,
        "--min-score-to-promote", "0.7",
        "--json"
      ]);
      const reviewedActionIds = plan.plan.actions
        .filter((action: any) => action.status === "review_required")
        .map((action: any) => action.id);
      const completedActionIds = plan.plan.actions
        .filter((action: any) => action.kind === "rehearse_repair")
        .map((action: any) => action.id);

      const application = await runContextCommand([
        "repair-apply",
        "--store", contextStore,
        "--memory-store", memoryStore,
        "--application-store", applicationStore,
        "--before", before.context.id,
        "--after", after.context.id,
        "--min-score-to-promote", "0.7",
        "--reviewed-actions", reviewedActionIds.join(","),
        "--completed-actions", completedActionIds.join(","),
        "--rehearsal-evidence", "workflow_eval_context_repair_rehearsal",
        "--application-evidence", "release_context_policy_review",
        "--actor", "cli-reviewer",
        "--json"
      ]);
      expect(application.summary).toMatchObject({ status: "applied", applied: true });

      const listed = await runContextCommand([
        "repair-policy-list",
        "--application-store", applicationStore,
        "--status", "applied",
        "--json"
      ]);
      const fetched = await runContextCommand([
        "repair-policy-get",
        application.application.id,
        "--application-store", applicationStore,
        "--json"
      ]);

      expect(listed.count).toBe(1);
      expect(listed.applications[0].id).toBe(application.application.id);
      // The clause this row is measured against: filters return their full policy patches.
      expect(listed.applications[0].policyPatch).toBeDefined();
      expect(listed.applications[0].policyPatch).toEqual(fetched.application.policyPatch);
      expect(listed.applications[0].policyPatch).toMatchObject({
        kind: "context_repair_policy_patch",
        preferredContextRecordId: after.context.id,
        rollbackContextRecordId: before.context.id
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function captureContext(
  specPath: string,
  contextStore: string,
  memoryStore: string,
  input: string,
  label: string
): Promise<any> {
  return runContextCommand([
    "capture",
    "--spec", specPath,
    "--store", contextStore,
    "--memory-store", memoryStore,
    "--workspace-id", "ws_repair_policy_list",
    "--input", input,
    "--label", label,
    "--json"
  ]);
}

async function runContextCommand(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: ContextCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    }
  };
  await contextCommand(args, io);
  return JSON.parse(chunks.join("")) as any;
}
