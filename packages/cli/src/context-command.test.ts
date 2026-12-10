import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { contextCommand, type ContextCommandIo } from "./context-command.js";

describe("context CLI command", () => {
  it("captures, lists, gets, and diffs file-backed context versions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-context-cli-"));
    const contextStore = path.join(tmp, "contexts.json");
    const memoryStore = path.join(tmp, "memory.json");
    const applicationStore = path.join(tmp, "context-repair-policies.json");
    const policyRecordStore = path.join(tmp, "context-repair-policy-records.sqlite");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_context_cli",
        name: "Context CLI Agent",
        instructions: "Answer from memory.",
        model: "echo",
        memory: {
          enabled: true,
          scopes: ["workspace"],
          topK: 5,
          // Full rendered answer policy is now accounted; keep this a fitting repair fixture.
          contextBudget: 1500
        }
      }, null, 2)}\n`, "utf8");
      const memory = new FileMemoryStore(memoryStore);
      await memory.put({
        scope: "workspace",
        workspaceId: "ws_context_cli",
        agentId: "agent_context_cli",
        kind: "procedural",
        content: "Capture context versions before releases.",
        tags: ["release"],
        importance: 0.8
      });

      const first = await runContextCommand([
        "capture",
        "--spec",
        specPath,
        "--store",
        contextStore,
        "--memory-store",
        memoryStore,
        "--workspace-id",
        "ws_context_cli",
        "--input",
        "What should happen before releases?",
        "--label",
        "baseline",
        "--rendered",
        "--json"
      ]);
      expect(first.context).toMatchObject({
        agentId: "agent_context_cli",
        label: "baseline",
        rendered: expect.stringContaining("Capture context versions before releases.")
      });

      await memory.put({
        scope: "workspace",
        workspaceId: "ws_context_cli",
        agentId: "agent_context_cli",
        kind: "procedural",
        content: "Diff context versions before rollout.",
        tags: ["release"],
        importance: 0.9
      });
      const second = await runContextCommand([
        "capture",
        "--spec",
        specPath,
        "--store",
        contextStore,
        "--memory-store",
        memoryStore,
        "--workspace-id",
        "ws_context_cli",
        "--input",
        "What should happen before rollout?",
        "--label",
        "candidate",
        "--json"
      ]);

      const listed = await runContextCommand(["list", "--store", contextStore, "--agent-id", "agent_context_cli", "--json"]);
      expect(listed.count).toBe(2);
      const fetched = await runContextCommand(["get", first.context.id, "--store", contextStore, "--json"]);
      expect(fetched.context.id).toBe(first.context.id);
      const diff = await runContextCommand([
        "diff",
        "--store",
        contextStore,
        "--from",
        first.context.id,
        "--to",
        second.context.id,
        "--json"
      ]);
      expect(diff.diff.changed).toBe(true);
      const repair = await runContextCommand([
        "repair-compare",
        "--store",
        contextStore,
        "--before",
        first.context.id,
        "--after",
        second.context.id,
        "--max-omitted",
        "0",
        "--json"
      ]);
      expect(repair.summary).toMatchObject({
        ready: true,
        changed: true,
        failedChecks: 0
      });
      expect(repair.comparison.checks.map((check: any) => check.kind)).toEqual(expect.arrayContaining(["freshness", "omitted_context"]));
      const repairPlan = await runContextCommand([
        "repair-optimize",
        "--store",
        contextStore,
        "--memory-store",
        memoryStore,
        "--before",
        first.context.id,
        "--after",
        second.context.id,
        "--min-score-to-promote",
        "0.7",
        "--json"
      ]);
      expect(repairPlan.summary).toMatchObject({
        status: "review_required",
        ready: true,
        promoteReady: false
      });
      expect(repairPlan.plan.actions.map((action: any) => action.kind)).toEqual(expect.arrayContaining(["index_repair_evidence", "rehearse_repair"]));
      const reviewActionIds = repairPlan.plan.actions
        .filter((action: any) => action.status === "review_required")
        .map((action: any) => action.id);
      const rehearseActionIds = repairPlan.plan.actions
        .filter((action: any) => action.kind === "rehearse_repair")
        .map((action: any) => action.id);
      const repairRehearsal = await runContextCommand([
        "repair-rehearse",
        "--store",
        contextStore,
        "--memory-store",
        memoryStore,
        "--before",
        first.context.id,
        "--after",
        second.context.id,
        "--min-score-to-promote",
        "0.7",
        "--reviewed-actions",
        reviewActionIds.join(","),
        "--completed-actions",
        rehearseActionIds.join(","),
        "--rehearsal-evidence",
        "workflow_eval_context_repair_rehearsal",
        "--json"
      ]);
      expect(repairRehearsal.summary).toMatchObject({
        status: "ready",
        promoteReady: true
      });
      expect(repairRehearsal.rehearsal.checks.map((check: any) => check.kind)).toEqual(expect.arrayContaining(["review_evidence", "rehearsal_evidence"]));
      const repairApplication = await runContextCommand([
        "repair-apply",
        "--store",
        contextStore,
        "--memory-store",
        memoryStore,
        "--application-store",
        applicationStore,
        "--before",
        first.context.id,
        "--after",
        second.context.id,
        "--min-score-to-promote",
        "0.7",
        "--reviewed-actions",
        reviewActionIds.join(","),
        "--completed-actions",
        rehearseActionIds.join(","),
        "--rehearsal-evidence",
        "workflow_eval_context_repair_rehearsal",
        "--application-evidence",
        "release_context_policy_review",
        "--actor",
        "cli-reviewer",
        "--json"
      ]);
      expect(repairApplication.summary).toMatchObject({
        status: "applied",
        decision: "promote_candidate",
        applied: true,
        applyReady: true
      });
      expect(repairApplication.application.policyPatch).toMatchObject({
        preferredContextRecordId: second.context.id,
        rollbackContextRecordId: first.context.id
      });
      expect(repairApplication.recorded).toBe(true);
      const applicationList = await runContextCommand([
        "repair-policy-list",
        "--application-store",
        applicationStore,
        "--status",
        "applied",
        "--json"
      ]);
      expect(applicationList.count).toBe(1);
      expect(applicationList.applications[0]).toMatchObject({
        id: repairApplication.application.id,
        policyId: "context_repair_policy"
      });
      const applicationGet = await runContextCommand([
        "repair-policy-get",
        repairApplication.application.id,
        "--application-store",
        applicationStore,
        "--json"
      ]);
      expect(applicationGet.application).toMatchObject({
        id: repairApplication.application.id,
        candidateContextRecordId: second.context.id
      });
      const promotedPolicy = await runContextCommand([
        "repair-policy-promote",
        repairApplication.application.id,
        // The context store holds the record the policy prefers; the promotion binds the policy to its org and user.
        "--store",
        contextStore,
        "--application-store",
        applicationStore,
        "--policy-store",
        policyRecordStore,
        "--status",
        "accepted",
        "--owner",
        "memory-platform",
        "--reviewer",
        "cli-reviewer",
        "--review-notes",
        "Accepted after rehearsal evidence.",
        "--json"
      ]);
      expect(promotedPolicy.record).toMatchObject({
        policyId: "context_repair_policy",
        status: "accepted",
        version: 1,
        applicationId: repairApplication.application.id
      });
      const secondRepairApplication = await runContextCommand([
        "repair-apply",
        "--store",
        contextStore,
        "--memory-store",
        memoryStore,
        "--application-store",
        applicationStore,
        "--before",
        first.context.id,
        "--after",
        second.context.id,
        "--min-score-to-promote",
        "0.7",
        "--reviewed-actions",
        reviewActionIds.join(","),
        "--completed-actions",
        rehearseActionIds.join(","),
        "--rehearsal-evidence",
        "workflow_eval_context_repair_rehearsal",
        "--application-evidence",
        "post_release_context_policy_review",
        "--actor",
        "cli-reviewer",
        "--json"
      ]);
      const promotedCurrentPolicy = await runContextCommand([
        "repair-policy-promote",
        secondRepairApplication.application.id,
        "--store",
        contextStore,
        "--application-store",
        applicationStore,
        "--policy-store",
        policyRecordStore,
        "--status",
        "promoted",
        "--owner",
        "memory-platform",
        "--reviewer",
        "cli-reviewer",
        "--json"
      ]);
      expect(promotedCurrentPolicy.record).toMatchObject({
        status: "promoted",
        version: 2,
        previousVersionId: promotedPolicy.record.id
      });
      const policyRecords = await runContextCommand([
        "repair-policy-record-list",
        "--policy-store",
        policyRecordStore,
        "--policy-id",
        "context_repair_policy",
        "--json"
      ]);
      expect(policyRecords.count).toBe(2);
      const policyRecord = await runContextCommand([
        "repair-policy-record-get",
        promotedCurrentPolicy.record.id,
        "--policy-store",
        policyRecordStore,
        "--json"
      ]);
      expect(policyRecord.record.previousVersionId).toBe(promotedPolicy.record.id);
      const rollbackRehearsal = await runContextCommand([
        "repair-policy-rollback-rehearse",
        "--policy-store",
        policyRecordStore,
        "--current",
        promotedCurrentPolicy.record.id,
        "--json"
      ]);
      expect(rollbackRehearsal.rehearsal).toMatchObject({
        status: "ready",
        restorable: true,
        rollbackPolicyRecordId: promotedPolicy.record.id
      });
      const rollbackApplication = await runContextCommand([
        "repair-policy-rollback",
        "--policy-store",
        policyRecordStore,
        "--current",
        promotedCurrentPolicy.record.id,
        "--execute",
        "--approved",
        "--approval-id",
        "context-repair-rollback-approval",
        "--reviewer",
        "cli-reviewer",
        "--json"
      ]);
      expect(rollbackApplication).toMatchObject({
        persisted: true,
        rollback: expect.objectContaining({
          status: "applied",
          passed: true
        })
      });
      const policyRecordsAfterRollback = await runContextCommand([
        "repair-policy-record-list",
        "--policy-store",
        policyRecordStore,
        "--json",
        "--full"
      ]);
      expect(policyRecordsAfterRollback.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: promotedPolicy.record.id, status: "promoted" }),
        expect.objectContaining({ id: promotedCurrentPolicy.record.id, status: "retired" })
      ]));
      expect(JSON.parse(await readFile(contextStore, "utf8"))).toMatchObject({
        contextVersions: [expect.objectContaining({ id: first.context.id }), expect.objectContaining({ id: second.context.id })]
      });
      expect(JSON.parse(await readFile(applicationStore, "utf8"))).toMatchObject({
        contextRepairPolicyApplications: [
          expect.objectContaining({ id: repairApplication.application.id }),
          expect.objectContaining({ id: secondRepairApplication.application.id })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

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
