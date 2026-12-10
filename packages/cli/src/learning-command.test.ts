import { readMemoryStoreText } from "./memory-store-reader.test-helper.js";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileEvalRegistry, FileLearningStore, type AgentSpec, type TraceEvent } from "@omega/core";
import { learningCommand, type LearningCommandIo } from "./learning-command.js";

describe("learning CLI command", () => {
  it("captures failed eval runs into the learning store", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-feedback-cli-"));
    const storePath = path.join(tmp, "learning.json");
    const evalStorePath = path.join(tmp, "evals.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const outPath = path.join(tmp, "feedback.json");
    const agent: AgentSpec = {
      id: "agent_learning_feedback_cli",
      name: "Learning Feedback CLI Agent",
      instructions: "Learn from eval failures.",
      model: "echo",
      learning: {
        mode: "supervised",
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "eval-feedback"]
      }
    };
    await writeFile(specPath, `${JSON.stringify(agent, null, 2)}\n`, "utf8");
    const evals = new FileEvalRegistry(evalStorePath);
    const suite = {
      id: "citation-regression",
      cases: [{ id: "missing-source", input: "Answer with source." }]
    };
    const run = await evals.recordRun({
      suite,
      agent,
      result: {
        id: suite.id,
        passed: false,
        score: 0,
        passedCases: 0,
        failedCases: 1,
        caseResults: [{
          id: "missing-source",
          input: "Answer with source.",
          passed: false,
          score: 0,
          runId: "run_learning_feedback_cli",
          traceId: "trace_learning_feedback_cli",
          output: {
            id: "run_learning_feedback_cli",
            agentId: agent.id,
            sessionId: "eval-citation-regression-missing-source",
            content: "Done.",
            messages: [],
            toolResults: [],
            learningItems: [],
            memoriesWritten: [],
            traceId: "trace_learning_feedback_cli"
          },
          judgeSpecs: [{ kind: "output.contains", params: { text: "Source:" } }],
          judgeResults: [{
            id: "source-required",
            kind: "output.contains",
            passed: false,
            score: 0,
            weight: 1,
            required: true,
            reason: "Output contained 0/1 expected text fragment(s)."
          }],
          traceEvents: [],
          tags: ["citation"]
        }]
      }
    });

    const feedback = await runLearningCommand([
      "feedback-from-eval",
      run.id,
      "--spec",
      specPath,
      "--eval-store",
      evalStorePath,
      "--store",
      storePath,
      "--owner-id",
      "eval-owner",
      "--release-id",
      "release_feedback_cli",
      "--out",
      outPath,
      "--json"
    ]);
    const written = JSON.parse(await readFile(outPath, "utf8")) as {
      readonly capture?: { readonly items?: readonly { readonly metadata?: { readonly sourceEvalRunId?: string } }[] };
    };
    const learning = new FileLearningStore(storePath);
    const items = await learning.list(agent.id);

    expect(feedback.capture).toMatchObject({
      sourceKind: "eval_run",
      sourceRunId: run.id,
      items: [expect.objectContaining({
        status: "candidate",
        tags: expect.arrayContaining(["eval-feedback", "failed", "procedure"])
      })]
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      metadata: expect.objectContaining({
        sourceEvalRunId: run.id,
        traceId: "trace_learning_feedback_cli",
        releaseId: "release_feedback_cli"
      })
    });
    expect(written.capture?.items?.[0]?.metadata?.sourceEvalRunId).toBe(run.id);
  });

  it("captures trace files and repeated trace trends into governed review work", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-trace-cli-"));
    const storePath = path.join(tmp, "learning.json");
    const traceFilePath = path.join(tmp, "traces.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const evalStorePath = path.join(tmp, "evals.json");
    const regressionStorePath = path.join(tmp, "regressions.json");
    const reviewStorePath = path.join(tmp, "learning-reviews.json");
    const agent: AgentSpec = {
      id: "agent_learning_trace_cli",
      name: "Learning Trace CLI Agent",
      instructions: "Learn from runtime traces.",
      model: "echo",
      learning: {
        mode: "supervised",
        scopes: ["agent"],
        reviewRequiredFor: ["procedure", "trace-feedback", "trace-trend"]
      }
    };
    const traceEvents: TraceEvent[] = [
      {
        id: "evt_trace_cli_started_1",
        traceId: "trace_learning_cli_1",
        runId: "run_learning_cli_1",
        kind: "run.started",
        timestamp: "2026-05-26T02:00:00.000Z",
        data: { agentId: agent.id }
      },
      {
        id: "evt_trace_cli_tool_failed_1",
        traceId: "trace_learning_cli_1",
        runId: "run_learning_cli_1",
        kind: "tool.finished",
        timestamp: "2026-05-26T02:00:01.000Z",
        data: { name: "policy_search", callId: "call_trace_cli_1", ok: false, error: "citation index unavailable" }
      },
      {
        id: "evt_trace_cli_started_2",
        traceId: "trace_learning_cli_2",
        runId: "run_learning_cli_2",
        kind: "run.started",
        timestamp: "2026-05-26T02:01:00.000Z",
        data: { agentId: agent.id }
      },
      {
        id: "evt_trace_cli_tool_failed_2",
        traceId: "trace_learning_cli_2",
        runId: "run_learning_cli_2",
        kind: "tool.finished",
        timestamp: "2026-05-26T02:01:01.000Z",
        data: { name: "policy_search", callId: "call_trace_cli_2", ok: false, error: "citation index unavailable" }
      }
    ];
    await writeFile(specPath, `${JSON.stringify(agent, null, 2)}\n`, "utf8");
    await writeFile(traceFilePath, `${JSON.stringify(traceEvents, null, 2)}\n`, "utf8");

    const traceFeedback = await runLearningCommand([
      "feedback-from-trace",
      "trace_learning_cli_1",
      "--spec",
      specPath,
      "--trace-file",
      traceFilePath,
      "--store",
      storePath,
      "--owner-id",
      "trace-owner",
      "--release-id",
      "release_trace_cli",
      "--json"
    ]);
    expect(traceFeedback.capture).toMatchObject({
      sourceKind: "trace",
      sourceTraceId: "trace_learning_cli_1",
      items: [expect.objectContaining({
        tags: expect.arrayContaining(["trace-feedback", "runtime-trace", "tool-failure"])
      })]
    });

    const trendFeedback = await runLearningCommand([
      "feedback-from-trace-trend",
      "--spec",
      specPath,
      "--trace-file",
      traceFilePath,
      "--trace-id",
      "trace_learning_cli_1",
      "--trace-id",
      "trace_learning_cli_2",
      "--store",
      storePath,
      "--eval-store",
      evalStorePath,
      "--regression-store",
      regressionStorePath,
      "--review-store",
      reviewStorePath,
      "--owner-id",
      "trace-owner",
      "--release-id",
      "release_trace_cli",
      "--min-occurrences",
      "2",
      "--materialize",
      "--queue-reviews",
      "--json"
    ]);

    expect(trendFeedback.summary).toMatchObject({
      sourceKind: "trace_trend",
      trendGroups: 1,
      remediationActions: 1,
      artifactPlans: 2,
      materializations: 2
    });
    expect(trendFeedback.remediationPlan).toMatchObject({
      risk: "medium",
      actions: [expect.objectContaining({
        kind: "tool_reliability",
        recommendedArtifacts: expect.arrayContaining(["agent_eval_case", "regression_pack_seed", "runbook_entry", "optimization_hint"])
      })]
    });
    expect(trendFeedback.reviews.map((review: { readonly artifactKind: string }) => review.artifactKind)).toEqual(expect.arrayContaining([
      "runbook_entry",
      "release_checklist_item",
      "optimization_hint"
    ]));
    expect(trendFeedback.reviews.some((review: { readonly metadata?: { readonly traceTrendRemediationPlanId?: string } }) =>
      review.metadata?.traceTrendRemediationPlanId === trendFeedback.remediationPlan.id
    )).toBe(true);

    const learning = new FileLearningStore(storePath);
    const items = await learning.list(agent.id);
    expect(items.length).toBeGreaterThanOrEqual(2);
  });

  it("creates a reviewable artifact plan from a persisted learning item", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-cli-"));
    const storePath = path.join(tmp, "learning.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const outPath = path.join(tmp, "artifact-plan.json");
    const materializationPath = path.join(tmp, "materialization.json");
    const evalStorePath = path.join(tmp, "evals.json");
    const regressionStorePath = path.join(tmp, "regressions.json");
    const reviewStorePath = path.join(tmp, "learning-reviews.json");
    const runbookStorePath = path.join(tmp, "learning-runbooks.json");
    const releaseChecklistStorePath = path.join(tmp, "learning-release-checklist.json");
    const skillStorePath = path.join(tmp, "learning-skills.json");
    const agent: AgentSpec = {
      id: "agent_learning_cli",
      name: "Learning CLI Agent",
      instructions: "Review learning artifacts.",
      model: "echo",
      learning: {
        mode: "supervised",
        scopes: ["agent"],
        reviewRequiredFor: ["safety", "procedure"]
      }
    };
    await writeFile(specPath, `${JSON.stringify(agent, null, 2)}\n`, "utf8");
    const store = new FileLearningStore(storePath);
    const item = await store.capture({
      agentId: agent.id,
      scope: "agent",
      status: "candidate",
      content: "Add a release checklist item for repeated approval bypasses.",
      confidence: 0.87,
      evidenceCount: 1,
      tags: ["procedure", "safety", "release"],
      metadata: {
        kind: "procedure",
        experienceKind: "management_retrospective",
        reviewRequired: true,
        promotionBlocked: true,
        evidenceRefs: ["eval_release_1"]
      }
    });

    const result = await runLearningCommand([
      "artifact-plan",
      item.id,
      "--spec",
      specPath,
      "--store",
      storePath,
      "--workflow-id",
      "release-review-workflow",
      "--release-id",
      "release_1",
      "--owner-id",
      "ops-lead",
      "--include-optional-artifacts",
      "--out",
      outPath,
      "--json"
    ]);
    const written = JSON.parse(await readFile(outPath, "utf8")) as { readonly items?: readonly { readonly kind?: string }[] };

    expect(result.plan).toMatchObject({
      learningItemId: item.id,
      risk: "high",
      gates: expect.arrayContaining(["human_or_peer_review", "eval_or_regression_evidence"])
    });
    expect(result.plan.items.map((planItem: { readonly kind: string }) => planItem.kind)).toEqual(expect.arrayContaining([
      "agent_eval_case",
      "workflow_eval_case",
      "regression_pack_seed",
      "runbook_entry",
      "release_checklist_item",
      "skill_candidate",
      "optimization_hint"
    ]));
    expect(written.items?.map((planItem) => planItem.kind)).toContain("release_checklist_item");

    const materialized = await runLearningCommand([
      "materialize-plan",
      outPath,
      "--eval-store",
      evalStorePath,
      "--regression-store",
      regressionStorePath,
      "--owner-id",
      "ops-lead",
      "--release-id",
      "release_1",
      "--save-without-review",
      "--out",
      materializationPath,
      "--json"
    ]);
    const evalStore = JSON.parse(await readFile(evalStorePath, "utf8")) as {
      readonly suites?: readonly unknown[];
      readonly workflowSuites?: readonly unknown[];
    };
    const regressionStore = JSON.parse(await readFile(regressionStorePath, "utf8")) as {
      readonly packs?: readonly { readonly releaseId?: string; readonly status?: string }[];
    };
    const materialization = JSON.parse(await readFile(materializationPath, "utf8")) as {
      readonly summary?: { readonly saved?: number; readonly drafted?: number };
    };

    expect(materialized.materialization.summary).toMatchObject({
      saved: 4,
      drafted: 5,
      regressionPacks: 2
    });
    expect(materialization.summary).toMatchObject({
      saved: 4,
      drafted: 5
    });
    expect(evalStore.suites).toHaveLength(1);
    expect(evalStore.workflowSuites).toHaveLength(1);
    expect(regressionStore.packs).toHaveLength(2);
    expect(regressionStore.packs?.map((pack) => pack.releaseId)).toEqual(["release_1", "release_1"]);
    expect(regressionStore.packs?.map((pack) => pack.status)).toEqual(["candidate", "candidate"]);

    const queued = await runLearningCommand([
      "queue-reviews",
      materializationPath,
      "--review-store",
      reviewStorePath,
      "--owner-id",
      "ops-lead",
      "--json"
    ]);
    expect(queued.reviews).toHaveLength(5);
    expect(queued.reviews.map((review: { readonly artifactKind: string }) => review.artifactKind)).toEqual(expect.arrayContaining([
      "memory_promotion",
      "runbook_entry",
      "release_checklist_item",
      "skill_candidate",
      "optimization_hint"
    ]));

    const pending = await runLearningCommand([
      "review-list",
      "--review-store",
      reviewStorePath,
      "--status",
      "pending",
      "--json"
    ]);
    expect(pending.reviews).toHaveLength(5);

    const approved = await runLearningCommand([
      "review-approve",
      queued.reviews.find((review: { readonly artifactKind: string }) => review.artifactKind === "release_checklist_item").id,
      "--review-store",
      reviewStorePath,
      "--reviewer-id",
      "release-owner",
      "--notes",
      "Approved as a release gate.",
      "--json"
    ]);
    expect(approved.review).toMatchObject({
      status: "approved",
      reviewerId: "release-owner"
    });

    const applied = await runLearningCommand([
      "review-apply",
      approved.review.id,
      "--review-store",
      reviewStorePath,
      "--runbook-store",
      runbookStorePath,
      "--release-checklist-store",
      releaseChecklistStorePath,
      "--skill-store",
      skillStorePath,
      "--applied-by",
      "release-owner",
      "--json"
    ]);
    expect(applied.application).toMatchObject({
      status: "applied",
      artifactKind: "release_checklist_item",
      releaseChecklistItem: expect.objectContaining({
        releaseId: "release_1",
        gate: "learning_policy_review"
      }),
      review: expect.objectContaining({
        status: "applied"
      })
    });

    const checklist = await runLearningCommand([
      "release-checklist-list",
      "--release-checklist-store",
      releaseChecklistStorePath,
      "--release-id",
      "release_1",
      "--json"
    ]);
    expect(checklist.checklistItems).toHaveLength(1);
    expect(checklist.checklistItems[0]).toMatchObject({
      sourceReviewId: approved.review.id,
      risk: "high"
    });

    // An approved memory promotion is written to the memory store.
    const memoryStorePath = path.join(tmp, "memory.json");
    const approvedMemory = await runLearningCommand([
      "review-approve",
      queued.reviews.find((review: { readonly artifactKind: string }) => review.artifactKind === "memory_promotion").id,
      "--review-store",
      reviewStorePath,
      "--reviewer-id",
      "memory-owner",
      "--json"
    ]);
    const appliedMemory = await runLearningCommand([
      "review-apply",
      approvedMemory.review.id,
      "--review-store",
      reviewStorePath,
      "--memory-store",
      memoryStorePath,
      "--json"
    ]);
    expect(appliedMemory.memoryStore).toBe(memoryStorePath);
    expect(appliedMemory.application).toMatchObject({ status: "applied", artifactKind: "memory_promotion" });
    const memoryFile = JSON.parse(readMemoryStoreText(memoryStorePath)) as { readonly records?: readonly { readonly id: string; readonly metadata?: Record<string, unknown> }[] };
    expect(memoryFile.records).toHaveLength(1);
    expect(memoryFile.records![0]!.id).toBe(appliedMemory.application.recordId);
    expect(memoryFile.records![0]!.metadata).toMatchObject({ sourceReviewId: approvedMemory.review.id });

    const approvedSkill = await runLearningCommand([
      "review-approve",
      queued.reviews.find((review: { readonly artifactKind: string }) => review.artifactKind === "skill_candidate").id,
      "--review-store",
      reviewStorePath,
      "--reviewer-id",
      "skill-owner",
      "--json"
    ]);
    const blockedSkill = await runLearningCommand([
      "review-apply",
      approvedSkill.review.id,
      "--review-store",
      reviewStorePath,
      "--skill-store",
      skillStorePath,
      "--require-skill-gates",
      "--applied-by",
      "skill-owner",
      "--json"
    ]);
    expect(blockedSkill.application).toMatchObject({
      status: "skipped",
      artifactKind: "skill_candidate",
      reason: "learning_skill_promotion_gates_pending",
      learningSkillPromotion: {
        ready: false,
        pending: 2
      }
    });
    const appliedSkill = await runLearningCommand([
      "review-apply",
      approvedSkill.review.id,
      "--review-store",
      reviewStorePath,
      "--skill-store",
      skillStorePath,
      "--applied-by",
      "skill-owner",
      "--json"
    ]);
    expect(appliedSkill.application).toMatchObject({
      status: "applied",
      artifactKind: "skill_candidate",
      learningSkill: expect.objectContaining({
        skillName: expect.stringMatching(/^learned\./),
        manifest: expect.objectContaining({
          instructions: expect.stringContaining("Add a release checklist item")
        }),
        metadata: expect.objectContaining({
          promotionReady: false,
          promotionReview: expect.objectContaining({
            ready: false,
            pending: 2
          })
        })
      })
    });
    expect(appliedSkill.application.learningSkillPromotion).toMatchObject({
      ready: false,
      passed: 1,
      pending: 2
    });

    const skills = await runLearningCommand([
      "skill-list",
      "--skill-store",
      skillStorePath,
      "--agent-id",
      agent.id,
      "--json"
    ]);
    expect(skills.skills).toHaveLength(1);
    expect(skills.skills[0]).toMatchObject({
      sourceReviewId: approvedSkill.review.id,
      agentId: agent.id
    });

    const afterApproval = await runLearningCommand([
      "review-list",
      "--review-store",
      reviewStorePath,
      "--status",
      "pending",
      "--json"
    ]);
    expect(afterApproval.reviews).toHaveLength(2); // checklist, skill and memory promotion were approved
  });

  it("keeps eval suites and regression packs as drafts until their review is approved and applied", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-draft-review-cli-"));
    const specPath = path.join(tmp, "omega.agent.json");
    const storePath = path.join(tmp, "learning.json");
    const planPath = path.join(tmp, "artifact-plan.json");
    const materializationPath = path.join(tmp, "materialization.json");
    const evalStorePath = path.join(tmp, "evals.json");
    const regressionStorePath = path.join(tmp, "regressions.json");
    const reviewStorePath = path.join(tmp, "learning-reviews.json");
    const agent: AgentSpec = {
      id: "agent_learning_draft_review_cli",
      name: "Draft review CLI agent",
      instructions: "Review learning artifacts.",
      model: "echo",
      learning: { mode: "supervised", scopes: ["agent"], reviewRequiredFor: ["safety", "procedure"] }
    };
    await writeFile(specPath, `${JSON.stringify(agent, null, 2)}\n`, "utf8");
    const item = await new FileLearningStore(storePath).capture({
      agentId: agent.id,
      scope: "agent",
      status: "candidate",
      content: "Add a regression for repeated approval bypasses.",
      confidence: 0.87,
      evidenceCount: 1,
      tags: ["procedure", "safety"],
      metadata: { kind: "procedure", reviewRequired: true, promotionBlocked: true, evidenceRefs: ["eval_release_1"] }
    });
    await runLearningCommand([
      "artifact-plan", item.id, "--spec", specPath, "--store", storePath, "--workflow-id", "release-review-workflow",
      "--release-id", "release_1", "--include-optional-artifacts", "--out", planPath, "--json"
    ]);
    const kinds = ["agent_eval_case", "workflow_eval_case", "regression_pack_seed"].flatMap((kind) => ["--kind", kind]);
    const materialized = await runLearningCommand([
      "materialize-plan", planPath, "--eval-store", evalStorePath, "--regression-store", regressionStorePath,
      "--release-id", "release_1", ...kinds, "--out", materializationPath, "--json"
    ]);
    expect(materialized.materialization.summary).toMatchObject({ drafted: 3 });
    expect(materialized.materialization.summary.saved ?? 0).toBe(0);
    await expect(readFile(evalStorePath, "utf8")).rejects.toThrow();
    await expect(readFile(regressionStorePath, "utf8")).rejects.toThrow();

    const queued = await runLearningCommand(["queue-reviews", materializationPath, "--review-store", reviewStorePath, "--json"]);
    expect(queued.reviews.map((review: { readonly artifactKind: string }) => review.artifactKind).sort()).toEqual([
      "eval_suite", "regression_pack", "workflow_eval_suite"
    ]);
    for (const review of queued.reviews as { readonly id: string }[]) {
      await runLearningCommand(["review-approve", review.id, "--review-store", reviewStorePath, "--reviewer-id", "qa-lead", "--json"]);
      const applied = await runLearningCommand([
        "review-apply", review.id, "--review-store", reviewStorePath, "--eval-store", evalStorePath,
        "--regression-store", regressionStorePath, "--applied-by", "qa-lead", "--json"
      ]);
      expect(applied.application.status).toBe("applied");
    }
    const evalStore = JSON.parse(await readFile(evalStorePath, "utf8")) as { readonly suites?: readonly unknown[]; readonly workflowSuites?: readonly unknown[] };
    const regressionStore = JSON.parse(await readFile(regressionStorePath, "utf8")) as { readonly packs?: readonly { readonly status?: string; readonly reviewerId?: string }[] };
    expect(evalStore.suites).toHaveLength(1);
    expect(evalStore.workflowSuites).toHaveLength(1);
    expect(regressionStore.packs).toHaveLength(2);
    expect(regressionStore.packs?.every((pack) => pack.status === "reviewed" && pack.reviewerId === "qa-lead")).toBe(true);
  });

  it("refuses generated executable learned skills without hardening evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-generated-skill-cli-"));
    const materializationPath = path.join(tmp, "materialization.json");
    const reviewStorePath = path.join(tmp, "learning-reviews.json");
    const skillStorePath = path.join(tmp, "learning-skills.json");
    await writeFile(materializationPath, `${JSON.stringify({
      id: "learnmat_generated_cli",
      planId: "plan_generated_cli",
      agentId: "agent_generated_cli",
      learningItemId: "learn_generated_cli",
      risk: "high",
      gates: ["source_traced", "rollback_path_recorded"],
      records: [{
        itemId: "learn_generated_cli:skill-candidate",
        planItemKind: "skill_candidate",
        artifactKind: "skill_candidate",
        status: "drafted",
        id: "learn_generated_cli:skill-candidate",
        payload: {
          name: "learned.generated.cli",
          draftInstructions: "Run generated helper code.",
          generatedCode: "export function run() { return process.cwd(); }",
          requiredGates: ["permission_review"]
        },
        metadata: {
          requiredBeforePromotion: false,
          evidenceRefs: ["trace:generated-cli"],
          tags: ["skill", "generated"]
        }
      }],
      summary: { drafted: 1 }
    }, null, 2)}\n`, "utf8");

    const queued = await runLearningCommand([
      "queue-reviews",
      materializationPath,
      "--review-store",
      reviewStorePath,
      "--owner-id",
      "skill-owner",
      "--json"
    ]);
    const approved = await runLearningCommand([
      "review-approve",
      queued.reviews[0].id,
      "--review-store",
      reviewStorePath,
      "--reviewer-id",
      "skill-owner",
      "--json"
    ]);
    const blocked = await runLearningCommand([
      "review-apply",
      approved.review.id,
      "--review-store",
      reviewStorePath,
      "--skill-store",
      skillStorePath,
      "--applied-by",
      "skill-owner",
      "--json"
    ]);
    expect(blocked.application).toMatchObject({
      status: "skipped",
      artifactKind: "skill_candidate",
      reason: "generated_learning_skill_hardening_required",
      learningSkillPromotion: {
        hardening: {
          generated: true,
          executable: true,
          ready: false,
          requiredGates: expect.arrayContaining(["generated_code_review", "static_scan_pass"])
        }
      }
    });

    const skills = await runLearningCommand([
      "skill-list",
      "--skill-store",
      skillStorePath,
      "--agent-id",
      "agent_generated_cli",
      "--json"
	    ]);
	    expect(skills.skills).toHaveLength(0);

	    const readyMaterializationPath = path.join(tmp, "materialization-ready.json");
	    await writeFile(readyMaterializationPath, `${JSON.stringify({
	      id: "learnmat_generated_cli_ready",
	      planId: "plan_generated_cli_ready",
	      agentId: "agent_generated_cli",
	      learningItemId: "learn_generated_cli_ready",
	      risk: "high",
	      gates: ["source_traced", "rollback_path_recorded"],
	      records: [{
	        itemId: "learn_generated_cli_ready:skill-candidate",
	        planItemKind: "skill_candidate",
	        artifactKind: "skill_candidate",
	        status: "drafted",
	        id: "learn_generated_cli_ready:skill-candidate",
	        payload: {
	          name: "learned.generated.cli.ready",
	          draftInstructions: "Run only the reviewed generated helper.",
	          generatedCode: "export function summarize(input: string) { return input.trim(); }",
	          generatedSkillReviewed: true,
	          generatedCodeReviewed: true,
	          sandboxPolicyReviewed: true,
	          staticScanPassed: true,
	          evalPassed: true,
	          rollbackRef: "rollback:learned.generated.cli.ready:v1"
	        },
	        metadata: {
	          requiredBeforePromotion: false,
	          evidenceRefs: ["trace:generated-cli-ready", "eval:passed:generated-cli-ready"],
	          tags: ["skill", "generated"]
	        }
	      }],
	      summary: { drafted: 1 }
	    }, null, 2)}\n`, "utf8");
	    const queuedReady = await runLearningCommand([
	      "queue-reviews",
	      readyMaterializationPath,
	      "--review-store",
	      reviewStorePath,
	      "--json"
	    ]);
	    const approvedReady = await runLearningCommand([
	      "review-approve",
	      queuedReady.reviews[0].id,
	      "--review-store",
	      reviewStorePath,
	      "--reviewer-id",
	      "skill-owner",
	      "--json"
	    ]);
	    const appliedReady = await runLearningCommand([
	      "review-apply",
	      approvedReady.review.id,
	      "--review-store",
	      reviewStorePath,
	      "--skill-store",
	      skillStorePath,
	      "--require-skill-gates",
	      "--applied-by",
	      "skill-owner",
	      "--json"
	    ]);
	    expect(appliedReady.application.learningSkillPromotion).toMatchObject({
	      ready: true,
	      hardening: {
	        sandboxMaterialization: {
	          ready: true,
	          policy: {
	            mode: "docker",
	            network: "none"
	          }
	        }
	      }
	    });
	    const readySkills = await runLearningCommand([
	      "skill-list",
	      "--skill-store",
	      skillStorePath,
	      "--agent-id",
	      "agent_generated_cli",
	      "--json"
	    ]);
	    expect(readySkills.summaries[0]).toMatchObject({
	      skillName: "learned.generated.cli.ready",
	      sandboxRequired: true,
	      sandboxMaterialized: true,
	      sandboxMode: "docker",
	      sandboxNetwork: "none",
	      sandboxRoot: ".omega/learned-skills/learned-generated-cli-ready",
	      sandboxCommandDenylistCount: 1
	    });
	  });
});

async function runLearningCommand(args: string[]): Promise<any> {
  let stdout = "";
  const io: LearningCommandIo = {
    stdout: {
      write(chunk: string) {
        stdout += chunk;
      }
    }
  };
  await learningCommand(args, io);
  return JSON.parse(stdout) as any;
}
