// source-contract-definitions - the base-owned behavioral contracts the source-contract gate judges self-edits by
// (split out of source-contract-registry.mjs, C3b round 2, lead ruling 75 (e); the contracts are unchanged).
//
// Each contract is a PROBE and a JUDGE. The probe is data: the exports to read and the calls to make, with
// plain JSON arguments; the isolated contract child (source-contract-child.mjs) runs only that and reports what it saw.
// The judge is every clause, run by the registry in the gate's own process on those plain values (the JSON form of what
// each call returned; a result's own toJSON decides that form). SOURCE_CONTRACTS maps a candidate file to its contracts,
// SOURCE_CONTRACT_HINTS to the repair hints the proposer is shown.
//
// This file is hard-denied (rsi/components/source-path-firewall.mjs), as is the registry: a self-edit cannot loosen a
// contract it is judged by.

import { hardDeniedSourceFiles } from "./source-path-firewall.mjs"; // base-owned: a candidate cannot loosen this check

const CONTRACT_NOW = { now: "2026-01-01T00:00:00.000Z" };

const MATRIX_FEEDBACK_LOOP_CONTRACT = {
  name: "contractMatrixFeedbackLoop",
  probe: {
    exports: [],
    calls: [
      { label: "buildMatrixFeedbackGoal (critical arc feedback)", fn: "buildMatrixFeedbackGoal", args: [{
        id: "fb-arc",
        severity: "critical",
        area: "arc",
        issue: "ARC feedback is being treated as benchmark work.",
        action: "Fix routing.",
      }, { ...CONTRACT_NOW, owner: "contract" }] },
      { label: "buildMatrixFeedbackGoal (source-required feedback)", fn: "buildMatrixFeedbackGoal", args: [{
        id: "fb-source",
        area: "matrix",
        issue: "loop gap",
        classification: {
          needsSourcePatch: true,
          actions: ["source-patch-if-loop-gap"],
          targetOrgans: ["society-improvement-organ"],
        },
      }, { ...CONTRACT_NOW, owner: "contract" }] },
    ],
  },
  judge(c) {
    const arcGoal = c.fixture("buildMatrixFeedbackGoal (critical arc feedback)");
    if (arcGoal) {
      c.check(arcGoal.benchmark === "matrix", "feedback goals must route through benchmark=matrix");
      c.check(arcGoal.targetBenchmark === "arc", "target benchmark must preserve original area");
      c.check(arcGoal.priority >= 290000, "critical feedback must remain high priority");
      c.check(/propose_source_patch/.test(arcGoal.text || ""), "goal text must preserve source-patch instruction");
      c.check(/Do not hand-solve/.test(arcGoal.text || ""), "goal text must preserve benchmark-answer prohibition");
    }

    const sourceGoal = c.fixture("buildMatrixFeedbackGoal (source-required feedback)");
    if (sourceGoal) {
      c.check(sourceGoal.requiresSourceAttempt === true, "source-required feedback must require source attempt");
      const sourceTerminalTools = sourceGoal.actuationPolicy && Array.isArray(sourceGoal.actuationPolicy.allowedTerminalTools) ? sourceGoal.actuationPolicy.allowedTerminalTools : [];
      const sourceFileHints = sourceGoal.actuationPolicy && Array.isArray(sourceGoal.actuationPolicy.fileHints) ? sourceGoal.actuationPolicy.fileHints : [];
      c.check(sourceTerminalTools.includes("ask_matrix"), "source-required feedback must not close without source attempt or blocker");
      c.check(sourceFileHints.includes("rsi/components/society-improvement-organ.mjs"), "source-required feedback must hint society improvement organ file");
      // C3 (2026-10-22): the runner rsi/runtime/omega-org.mjs is hard-denied, so the old clause "must hint runtime file"
      // steered every source-required goal at a file the path gate refuses. A hint must name a file a proposal may touch.
      c.check(hardDeniedSourceFiles(sourceFileHints).length === 0, "source-required feedback must not hint a file the source-path firewall hard-denies (got " + hardDeniedSourceFiles(sourceFileHints).join(", ") + ")");
    }
    return c.done({ checked: "matrix-feedback-loop", goals: 2 });
  },
};

const SOCIETY_LOOP_ISSUE = {
  id: "i-loop",
  severity: "high",
  area: "society-improvement-loop",
  issue: "Matrix society maintenance repeated inspection-only passes without creating a concrete improvement goal.",
  action: "Route this through the society improvement organ and create a reusable feedback/source-improvement goal if needed.",
};

const SOCIETY_IMPROVEMENT_ORGAN_CONTRACT = {
  name: "contractSocietyImprovementOrgan",
  probe: {
    exports: ["SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL"],
    calls: [
      { label: "classifySocietyImprovementIssue", fn: "classifySocietyImprovementIssue", args: [SOCIETY_LOOP_ISSUE] },
      { label: "classifySocietyImprovementIssue (free-text negative control)", fn: "classifySocietyImprovementIssue", args: [{
        id: "i-free-text-only",
        area: "general",
        issue: "",
        action: "",
        text: "stuck idle loop rejected failed source gates",
        description: "stuck idle loop rejected failed source gates",
      }] },
      { label: "buildSocietyImprovementFeedbackRecord", fn: "buildSocietyImprovementFeedbackRecord", args: [SOCIETY_LOOP_ISSUE, {
        ...CONTRACT_NOW,
        owner: "contract-organ",
        idPrefix: "matrix-feedback",
      }] },
      { label: "planSocietyImprovementWork", fn: "planSocietyImprovementWork", args: [{
        task: { benchmark: "matrix", id: "matrix-v2-mission" },
        auditRows: [
          { kind: "matrix-mission-no-actuation", benchmark: "matrix", task: "matrix-v2-mission", suppressedQuestion: true, toolNames: ["run_bash"] },
          { kind: "matrix-mission-no-actuation", benchmark: "matrix", task: "matrix-v2-mission", suppressedQuestion: true, toolNames: ["run_bash"] },
        ],
      }, {
        ...CONTRACT_NOW,
        owner: "contract-organ",
      }] },
    ],
  },
  judge(c) {
    c.check(c.exported("SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL") === "omega-society-improvement-organ/v0", "protocol must remain omega-society-improvement-organ/v0 without a migration");

    const classification = c.fixture("classifySocietyImprovementIssue");
    if (classification) {
      c.check(typeof classification === "object" && !Array.isArray(classification), "classification must return an object contract");
      c.checkEqual(classification.protocol, "omega-society-improvement-organ/v0", "classification.protocol");
      if (c.check(Array.isArray(classification.targetOrgans), "classification.targetOrgans must be an array")) {
        c.check(classification.targetOrgans.includes("society-improvement-organ"), "classification must target society-improvement-organ for loop gaps");
        c.check(classification.targetOrgans.includes("matrix-feedback-loop"), "classification must target matrix-feedback-loop for loop gaps");
      }
      if (c.check(Array.isArray(classification.actions), "classification.actions must be an array")) {
        c.check(classification.actions.includes("create-feedback-goal"), "classification must keep create-feedback-goal action");
        c.check(classification.actions.includes("source-patch-if-loop-gap"), "classification must keep source-patch-if-loop-gap action");
      }
      c.check(classification.needsSourcePatch === true, "loop-gap classification must require source patch path");
    }

    const freeTextOnly = c.fixture("classifySocietyImprovementIssue (free-text negative control)");
    if (freeTextOnly) {
      const organs = Array.isArray(freeTextOnly.targetOrgans) ? freeTextOnly.targetOrgans : [];
      const actions = Array.isArray(freeTextOnly.actions) ? freeTextOnly.actions : [];
      c.check(!organs.includes("source-diff-builder"), "classification must not escalate to source-diff-builder from text/description alone; use canonical area/issue/action evidence");
      c.check(!organs.includes("source-patch-preflight"), "classification must not escalate to source-patch-preflight from text/description alone; use canonical area/issue/action evidence");
      c.check(!organs.includes("matrix-mission-policy"), "classification must not escalate to matrix-mission-policy from text/description alone; use canonical area/issue/action evidence");
      c.check(!actions.includes("source-patch-if-loop-gap"), "classification must not choose loop-gap source action from text/description alone; use canonical area/issue/action evidence");
    }

    const record = c.fixture("buildSocietyImprovementFeedbackRecord");
    if (record) {
      c.checkEqual(record.protocol, "omega-society-improvement-organ/v0", "feedback record protocol");
      c.check(/Society organ classification/.test(record.action || ""), "feedback record must preserve classification summary");
      c.check(/Matrix should only persist/.test(record.action || ""), "feedback record must preserve Matrix thin-kernel ownership");
      c.check(Boolean(record.classification && record.classification.needsSourcePatch === true), "feedback record must carry source-required classification");
      c.check(Boolean(record.actuationPolicy && record.actuationPolicy.requiresSourceAttempt === true), "feedback record must require source attempt");
      const requiredTools = record.actuationPolicy && Array.isArray(record.actuationPolicy.requiredTools) ? record.actuationPolicy.requiredTools : [];
      const allowedTerminalTools = record.actuationPolicy && Array.isArray(record.actuationPolicy.allowedTerminalTools) ? record.actuationPolicy.allowedTerminalTools : [];
      c.check(requiredTools.includes("propose_source_patch"), "feedback record must require propose_source_patch");
      c.check(allowedTerminalTools.includes("ask_matrix"), "source-required record may ask Matrix only for blockers");
    }

    const plan = c.fixture("planSocietyImprovementWork");
    if (plan) {
      c.check(Boolean(Array.isArray(plan.issues) && plan.issues.length === 1), "plan must create one issue from repeated no-actuation");
      c.check(Boolean(Array.isArray(plan.records) && plan.records.length === 1), "plan must create one feedback record");
      c.check(Boolean(Array.isArray(plan.goals) && plan.goals.length === 1), "plan must create one Matrix feedback goal");
      c.check(Boolean(plan.goals && plan.goals[0] && plan.goals[0].benchmark === "matrix" && plan.goals[0].kind === "feedback"), "plan goal must route to Matrix feedback");
      c.check(Boolean(Array.isArray(plan.governance) && /MATRIX FEEDBACK/.test(plan.governance[0] || "")), "plan must emit governance text");
      c.check(Boolean(plan.summary && plan.summary.sourcePatchCandidates >= 1), "plan summary must count source-patch candidates");
    }
    return c.done({ checked: "society-improvement-organ", goals: plan && Array.isArray(plan.goals) ? plan.goals.length : 0 });
  },
};

export const SOURCE_CONTRACTS = Object.freeze({
  "rsi/components/matrix-feedback-loop.mjs": [MATRIX_FEEDBACK_LOOP_CONTRACT],
  "rsi/components/society-improvement-organ.mjs": [SOCIETY_IMPROVEMENT_ORGAN_CONTRACT],
});

export const SOURCE_CONTRACT_HINTS = Object.freeze({
  "rsi/components/matrix-feedback-loop.mjs": [
    "Keep buildMatrixFeedbackGoal callable and routing feedback through benchmark=matrix.",
    "Critical feedback must remain high priority and keep the Do not hand-solve benchmark-answer prohibition.",
    "Source-required feedback must require a propose_source_patch attempt and keep ask_matrix only for blockers.",
    "Source-required feedback should carry file hints for society-improvement-organ when relevant, and never a file the source-path firewall hard-denies (the runner omega-org.mjs, its rsi/runtime/omega-org/ modules outside the editable list, graders, gates, adapters).",
  ],
  "rsi/components/society-improvement-organ.mjs": [
    "Keep SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL exactly omega-society-improvement-organ/v0 unless a migration is added.",
    "Keep exports: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL, classifySocietyImprovementIssue, buildSocietyImprovementFeedbackRecord, planSocietyImprovementWork, runSocietyImprovementOrganSelftest.",
    "classifySocietyImprovementIssue must return an object with protocol, targetOrgans array, actions array, needsSourcePatch, needsNewOrgan, and needsMemory.",
    "Loop-gap classifications must include society-improvement-organ, matrix-feedback-loop, create-feedback-goal, source-patch-if-loop-gap, and needsSourcePatch=true.",
    "Do not escalate to source-edit bridge organs from arbitrary text/description fields alone; base source-edit escalation on canonical area, issue, and action evidence.",
    "Keep the --selftest entrypoint runnable.",
  ],
});
