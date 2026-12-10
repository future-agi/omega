export function createMatrixMemberTools(dependencies, state) {
  const {
    BRAIN,
    CTX,
    GOALS_FILE,
    LIVE_REPO,
    MATRIX_ESCALATIONS,
    MATRIX_V2,
    SOURCE_LINEAGE_LEDGER,
    TEAM_ID,
    appendEditPattern,
    appendFileSync,
    appendOrgAudit,
    buildEditPatternRecord,
    buildRepoAnchoredEditDiff,
    buildRepoFileReplacementDiff,
    closeMatrixGoals,
    createHash,
    currentExecutingMatrixGoal,
    currentExecutingMatrixGoalId,
    dirname,
    findOpenMatrixQuestion,
    holdMatrixGoalForQuestion,
    isMatrixGoalTerminalStatus,
    loadEditPatterns,
    loadJSON,
    loadJSONL,
    matrixSourceActuationCloseBlock,
    mkdirSync,
    mutateGoalsState,
    planSourceRepair,
    proposeSourcePatch,
    recordRejectedSourcePatch,
    renderEditPatternHints,
    renderSourceEditContractContext,
    renderSourceRepairPrompt,
    resolve,
    tool,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("Matrix member tool state is required");

const proposeSourcePatchTool = tool({
  name: "propose_source_patch",
  description: "Propose a source-code improvement to Omega itself. Creates a child Git lineage/worktree and evidence only; it does NOT modify the live runner. PREFERRED WORKFLOW: (1) read the SOURCE EDIT CONTRACT CONTEXT for the target file, (2) submit anchored surgical edits via editsJson='[{\"oldText\":\"<exact unique text from the CURRENT file>\",\"newText\":\"...\"}]' plus targetFilePath (safest: untouched code cannot change), (3) validate with dryRun=\"1\" — runs the FULL gate (apply+syntax+exports+selftests+contracts) and returns EVERY failing clause without recording a rejection, (4) resubmit the same arguments without dryRun. Whole-file mode (targetFilePath+targetFileNewContent) and raw unified diff remain available. Use for reusable runner/organ bugs, routing, prompt/tool wiring, or memory/lineage gaps. Do not use it for benchmark answers.",
  inputSchema: {
    diff: "string",
    targetFilePath: "string",
    targetFileNewContent: "string",
    editsJson: "string",
    dryRun: "string",
    rationale: "string",
    expectedMetricDelta: "string",
    riskClass: "string",
    verificationPlan: "string",
    rollbackPlan: "string",
    touchedFiles: "string",
  },
  execute: async ({ diff, targetFilePath, targetFileNewContent, editsJson, dryRun, rationale, expectedMetricDelta, riskClass, verificationPlan, rollbackPlan, touchedFiles }, ctx) => {
    const by = (ctx && (ctx.callerId || ctx.memberName || (ctx.agent && (ctx.agent.id || ctx.agent.name)))) || "member";
    const files = String(touchedFiles || "")
      .split(/[,;\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
    let finalDiff = String(diff || "");
    const isDryRun = /^(1|true|yes)$/i.test(String(dryRun || "").trim());
    // Edit mode for the pattern memory: anchored (editsJson) beats whole-file
    // beats raw diff. Whole-file mode requires actual file content; targetFilePath
    // alone is often just an anchored-edit hint and must not imply empty-file
    // replacement.
    let wholeFileContentProvided = targetFileNewContent != null && String(targetFileNewContent).length > 0;
    let editMode = wholeFileContentProvided ? "whole-file" : "diff";
    const EDIT_PATTERNS_FILE = resolve(BRAIN, "source-edit-patterns.jsonl");
    const recordPattern = (outcome, rec, reasons) => {
      try {
        appendEditPattern(EDIT_PATTERNS_FILE, buildEditPatternRecord({
          outcome,
          targetFile: files[0] || (rec && Array.isArray(rec.touchedFiles) ? rec.touchedFiles[0] : "") || "",
          mode: editMode,
          proposalId: rec && rec.proposalId,
          bytes: finalDiff.length,
          reasons: (reasons || []).slice(0, 8),
        }));
      } catch {}
    };
    const sourceEditContextFor = (extraRows = []) => {
      let goal = null;
      try { goal = currentExecutingMatrixGoal && currentExecutingMatrixGoal(); } catch {}
      const goalIds = [
        state.CURRENT_TASK && state.CURRENT_TASK.id,
        goal && goal.id,
      ].filter(Boolean);
      const contextText = renderSourceEditContractContext({
        sourceRoot: LIVE_REPO,
        files,
        sourceRows: [
          ...loadJSONL(SOURCE_LINEAGE_LEDGER, Math.max(1000, Number(process.env.OMEGA_MATRIX_SOURCE_FEEDBACK_ROWS || 5000))),
          ...extraRows,
        ],
        goalIds,
        maxChars: Number(process.env.OMEGA_SOURCE_EDIT_CONTRACT_CONTEXT_CHARS || 50000),
      });
      // Focused repair plan (all failing clauses of the newest rejection + repeat
      // escalation) and historical edit-pattern hints ride along with the context.
      let repairText = "";
      try {
        repairText = renderSourceRepairPrompt(planSourceRepair({
          rows: [...loadJSONL(SOURCE_LINEAGE_LEDGER, 2000), ...extraRows],
          files,
        }), Number(process.env.OMEGA_SOURCE_REPAIR_PROMPT_CHARS || 2200));
      } catch {}
      let patternText = "";
      try {
        patternText = renderEditPatternHints(loadEditPatterns(EDIT_PATTERNS_FILE, { targetFile: files[0] || "", limit: 200 }), {
          targetFile: files[0] || "",
          maxChars: Number(process.env.OMEGA_SOURCE_EDIT_PATTERN_CHARS || 900),
        });
      } catch {}
      return [contextText, repairText, patternText].filter(Boolean).join("\n\n");
    };
    // ANCHORED SURGICAL EDITS: exact-match replacements against the source-live
    // base. Preferred over whole-file regeneration (untouched code cannot change)
    // and over model-authored hunks (no hunk arithmetic to corrupt).
    const rawEditsJson = String(editsJson || "").trim();
    if (rawEditsJson && wholeFileContentProvided) {
      try {
        const parsed = JSON.parse(rawEditsJson);
        const list = Array.isArray(parsed) ? parsed : [];
        const actionable = list.some((edit) => {
          const oldText = String(edit && edit.oldText != null ? edit.oldText : "");
          const newText = String(edit && edit.newText != null ? edit.newText : "");
          return oldText && oldText !== newText;
        });
        if (!actionable) {
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "source-patch-nonactionable-anchors-using-whole-file",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          });
          editsJson = "";
        }
      } catch {
        // Invalid JSON is still an anchored-edit error below; do not silently
        // reinterpret malformed anchors as a broad file replacement.
      }
    }
    if (String(editsJson || "").trim()) {
      editMode = "anchored";
      let edits = null;
      try { edits = JSON.parse(String(editsJson)); } catch (e) {
        return { ok: false, decision: "anchored-edit-invalid", message: "editsJson is not valid JSON (expected [{\"oldText\":\"...\",\"newText\":\"...\"}]): " + String(e && e.message).slice(0, 200) };
      }
      const targetHint = String(targetFilePath || "").trim() || files[0] || "";
      if (!targetHint) {
        return { ok: false, decision: "anchored-edit-invalid", message: "editsJson requires targetFilePath (repo-relative, e.g. rsi/components/x.mjs)" };
      }
      const builtAnchored = buildRepoAnchoredEditDiff({
        sourceRoot: LIVE_REPO,
        targetFilePath: targetHint,
        edits,
        tempRoot: resolve(CTX, "rsi-git/tmp/source-diff"),
        maxBytes: Number(process.env.OMEGA_SOURCE_PATCH_MAX_BYTES || (4 * 1024 * 1024)),
        baseGitDir: resolve(CTX, "rsi-git/bare/omega.git"),
        baseRef: "refs/heads/rsi/source/live",
      });
      if (!builtAnchored.ok) {
        if (!files.includes(targetHint)) files.push(targetHint);
        const rec = recordRejectedSourcePatch({
          diff: finalDiff,
          reason: "anchored edit could not be built: " + (builtAnchored.reason || "unknown reason"),
          rationale: String(rationale || ""),
          expectedMetricDelta: expectedMetricDelta || null,
          riskClass: riskClass || "ordinary",
          verificationPlan: String(verificationPlan || ""),
          rollbackPlan: String(rollbackPlan || ""),
          touchedFiles: files,
          proposer: "team" + TEAM_ID + "-" + by,
          benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          sourceRepo: LIVE_REPO,
        });
        recordPattern("rejected", rec, [rec.reason, rec.applyReason].filter(Boolean));
        const sourceEditContractContext = sourceEditContextFor([rec]);
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "source-patch-anchored-build-failed",
          team: TEAM_ID,
          by,
          benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          proposalId: rec.proposalId,
          decision: rec.decision,
          reason: builtAnchored.reason,
        });
        return {
          ok: false,
          proposalId: rec.proposalId,
          decision: "anchored-edit-failed",
          touchedFiles: files,
          pathGate: rec.pathGate,
          sourceEditContractContext,
          message: "Anchored edit could not be built and was recorded as rejected source-lineage feedback; fix the anchors and retry: " + (builtAnchored.reason || "unknown reason") +
            (sourceEditContractContext ? "\n\n" + sourceEditContractContext : ""),
        };
      }
      finalDiff = builtAnchored.diff;
      if (builtAnchored.repoPath && !files.includes(builtAnchored.repoPath)) files.push(builtAnchored.repoPath);
      targetFilePath = null;
      targetFileNewContent = null;
      wholeFileContentProvided = false;
    }
    if (wholeFileContentProvided) {
      const built = buildRepoFileReplacementDiff({
        sourceRoot: LIVE_REPO,
        targetFilePath: String(targetFilePath || ""),
        targetFileNewContent: String(targetFileNewContent ?? ""),
        tempRoot: resolve(CTX, "rsi-git/tmp/source-diff"),
        maxBytes: Number(process.env.OMEGA_SOURCE_PATCH_MAX_BYTES || (4 * 1024 * 1024)),
        baseGitDir: resolve(CTX, "rsi-git/bare/omega.git"),
        baseRef: "refs/heads/rsi/source/live",
      });
      if (!built.ok) {
        const targetHint = String(targetFilePath || "").trim();
        if (targetHint && !files.includes(targetHint)) files.push(targetHint);
        if (finalDiff.trim()) {
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "source-patch-builder-fallback-to-diff",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            reason: built.reason,
          });
        } else {
          const rec = recordRejectedSourcePatch({
            diff: finalDiff,
            reason: built.reason || "source diff builder rejected the request",
            rationale: String(rationale || ""),
            expectedMetricDelta: expectedMetricDelta || null,
            riskClass: riskClass || "ordinary",
            verificationPlan: String(verificationPlan || ""),
            rollbackPlan: String(rollbackPlan || ""),
            touchedFiles: files,
            proposer: "team" + TEAM_ID + "-" + by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            sourceRepo: LIVE_REPO,
          });
          const sourceEditContractContext = sourceEditContextFor([rec]);
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "source-patch-proposal-rejected",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            proposalId: rec.proposalId,
            decision: rec.decision,
            reason: built.reason,
          });
          return {
            ok: false,
            proposalId: rec.proposalId,
            decision: rec.decision,
            touchedFiles: rec.touchedFiles,
            pathGate: rec.pathGate,
            sourceEditContractContext,
            message: "Source diff builder rejected the request: " + (built.reason || "unknown reason") +
              (sourceEditContractContext ? "\n\n" + sourceEditContractContext : ""),
          };
        }
      } else {
        finalDiff = built.diff;
        if (built.repoPath && !files.includes(built.repoPath)) files.push(built.repoPath);
      }
    }
    try {
      const rec = proposeSourcePatch({
        diff: finalDiff,
        rationale: String(rationale || ""),
        expectedMetricDelta: expectedMetricDelta || null,
        riskClass: riskClass || "ordinary",
        verificationPlan: String(verificationPlan || ""),
        rollbackPlan: String(rollbackPlan || ""),
        touchedFiles: files,
        proposer: "team" + TEAM_ID + "-" + by,
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        sourceRepo: LIVE_REPO,
        dryRun: isDryRun,
      });
      if (isDryRun) {
        // Dry run: the FULL gate ran in a throwaway worktree; nothing was
        // ledgered or pushed. Return every failing check so the fix happens
        // in THIS member turn, then resubmit without dryRun.
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "source-patch-dryrun",
          team: TEAM_ID,
          by,
          benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          proposalId: rec.proposalId,
          decision: rec.decision,
          applyOk: rec.applyOk,
          syntaxOk: rec.syntaxOk,
        });
        const dryFailing = (Array.isArray(rec.syntaxChecks) ? rec.syntaxChecks : []).filter((check) => check && check.ok === false);
        if (rec.decision !== "dry-run-pass") {
          recordPattern("precheck-failed", rec, [rec.reason, rec.applyReason, ...dryFailing.map((c) => c.reason)].filter(Boolean));
        }
        // AUTO-SUBMIT ON PASS (default-ON): a passing dry run converts to the real
        // proposal in the SAME tool call. Losing a converged patch because the
        // member turn/lane ended between dry-run-pass and resubmission was a real
        // failure mode (22:55 Jul 1: dry-run-pass, lane restarted, work lost).
        // Fail-closed: the real submission runs the ENTIRE gate again.
        if (rec.decision === "dry-run-pass" && process.env.OMEGA_SOURCE_DRYRUN_AUTOSUBMIT !== "0") {
          const real = proposeSourcePatch({
            diff: finalDiff,
            rationale: String(rationale || ""),
            expectedMetricDelta: expectedMetricDelta || null,
            riskClass: riskClass || "ordinary",
            verificationPlan: String(verificationPlan || ""),
            rollbackPlan: String(rollbackPlan || ""),
            touchedFiles: files,
            proposer: "team" + TEAM_ID + "-" + by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            sourceRepo: LIVE_REPO,
          });
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "source-patch-dryrun-autosubmit",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            proposalId: real.proposalId,
            decision: real.decision,
          });
          recordPattern(
            real.decision === "candidate-ready" || real.decision === "amendment-ready" ? "accepted" : "rejected",
            real,
            (Array.isArray(real.syntaxChecks) ? real.syntaxChecks : []).filter((c) => c && c.ok === false).map((c) => c.reason)
          );
          return {
            ok: real.decision === "candidate-ready" || real.decision === "amendment-ready",
            dryRun: false,
            autoSubmitted: true,
            proposalId: real.proposalId,
            decision: real.decision,
            touchedFiles: real.touchedFiles,
            pathGate: real.pathGate,
            syntaxOk: real.syntaxOk,
            childCommit: real.childCommit,
            branch: real.branch,
            promotionCommand: real.promotionCommand,
            message: real.decision === "candidate-ready" || real.decision === "amendment-ready"
              ? "DRY RUN PASSED and the proposal was AUTO-SUBMITTED: " + real.decision + " (" + real.proposalId + "). Matrix promotion/restart decides adoption — no further action needed from you."
              : "Dry run passed but the real submission was " + real.decision + ": " + (real.reason || real.applyReason || real.commitReason || "see checks"),
          };
        }
        const dryContext = rec.decision === "dry-run-pass" ? "" : sourceEditContextFor([rec]);
        return {
          ok: rec.decision === "dry-run-pass",
          dryRun: true,
          proposalId: rec.proposalId,
          decision: rec.decision,
          touchedFiles: rec.touchedFiles,
          pathGate: rec.pathGate,
          applyOk: rec.applyOk,
          applyReason: rec.applyReason,
          syntaxOk: rec.syntaxOk,
          syntaxChecks: rec.syntaxChecks,
          sourceEditContractContext: dryContext,
          message: rec.decision === "dry-run-pass"
            ? "DRY RUN PASSED the full gate (path + preflight + apply + syntax + exports + selftests + contracts). Resubmit the SAME arguments without dryRun to create the child lineage."
            : "DRY RUN FAILED (nothing recorded): " + (rec.reason || rec.applyReason || "see syntaxChecks") +
              (dryContext ? "\n\n" + dryContext : ""),
        };
      }
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "source-patch-proposal",
        team: TEAM_ID,
        by,
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        proposalId: rec.proposalId,
        decision: rec.decision,
        syntaxOk: rec.syntaxOk,
        branch: rec.branch,
        childCommit: rec.childCommit,
      });
      const syntaxFailure = (Array.isArray(rec.syntaxChecks) ? rec.syntaxChecks : [])
        .filter((check) => check && check.ok === false)
        .slice(0, 3)
        .map((check) => [check.file, check.kind, check.reason].filter(Boolean).join(" "))
        .join(" | ")
        .replace(/\s+/g, " ")
        .slice(0, 500);
      recordPattern(
        rec.decision === "candidate-ready" || rec.decision === "amendment-ready" ? "accepted" : "rejected",
        rec,
        (Array.isArray(rec.syntaxChecks) ? rec.syntaxChecks : []).filter((check) => check && check.ok === false).map((check) => check.reason)
          .concat([rec.reason, rec.applyReason].filter(Boolean))
      );
      const sourceEditContractContext = rec.decision === "candidate-ready" ? "" : sourceEditContextFor([rec]);
      return {
        ok: rec.decision === "candidate-ready",
        proposalId: rec.proposalId,
        decision: rec.decision,
        touchedFiles: rec.touchedFiles,
        pathGate: rec.pathGate,
        syntaxOk: rec.syntaxOk,
        syntaxChecks: rec.syntaxChecks,
        childCommit: rec.childCommit,
        branch: rec.branch,
        worktreeRepo: rec.worktreeRepo,
        promotionCommand: rec.promotionCommand,
        sourceEditContractContext,
        message: rec.decision === "candidate-ready"
          ? "Source candidate committed to child lineage. Matrix promotion/restart is still required."
          : "Source proposal held/rejected by the matrix gate: " + (rec.reason || rec.applyReason || rec.commitReason || syntaxFailure || "see pathGate/syntaxChecks") +
            (sourceEditContractContext ? "\n\n" + sourceEditContractContext : ""),
      };
    } catch (e) {
      const message = String(e && e.message || e).slice(0, 500);
      appendOrgAudit({ ts: new Date().toISOString(), kind: "source-patch-proposal-error", team: TEAM_ID, by, message });
      return { ok: false, decision: "error", message };
    }
  },
});

const askMatrixTool = tool({
  name: "ask_matrix",
  description: "Escalate a blocking question to the Matrix supervisor/operator. Use only for missing decisions, ambiguous acceptance criteria, credentials, safety gates, or irreversible choices. Keep working on reversible subtasks after asking.",
  inputSchema: {
    question: "string",
    options: "string",
    urgency: "string",
    context: "string",
  },
  execute: async ({ question, options, urgency, context }, ctx) => {
    const by = (ctx && (ctx.callerId || ctx.memberName || (ctx.agent && (ctx.agent.id || ctx.agent.name)))) || "member";
    const q = String(question || "").trim();
    if (!q) return { ok: false, reason: "question is required" };
    const goalId = currentExecutingMatrixGoalId() || null;
    const ts = new Date().toISOString();
    const existingQuestion = findOpenMatrixQuestion(loadJSONL(MATRIX_ESCALATIONS), {
      goalId,
      question: q,
      now: ts,
      maxAgeMs: Number(process.env.OMEGA_MATRIX_ESCALATION_DEDUPE_MS || (6 * 60 * 60 * 1000)),
    });
    if (existingQuestion.ok && existingQuestion.question) {
      appendOrgAudit({
        ts,
        kind: "matrix-question-duplicate",
        id: existingQuestion.question.id,
        team: TEAM_ID,
        by,
        goalId,
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        duplicateOf: existingQuestion.question.id,
      });
      return {
        ok: true,
        id: existingQuestion.question.id,
        duplicateOf: existingQuestion.question.id,
        goalHeld: false,
        message: "Open Matrix question already exists; reusing " + existingQuestion.question.id + ".",
      };
    }
    const id = "q-" + Date.now().toString(36) + "-" + createHash("sha1").update(q + process.pid + TEAM_ID).digest("hex").slice(0, 8);
    const rec = {
      ts,
      id,
      kind: "question",
      team: TEAM_ID,
      matrixRole: process.env.OMEGA_ORG_MATRIX_ROLE || "",
      benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
      task: state.CURRENT_TASK && state.CURRENT_TASK.id,
      goalId,
      by,
      urgency: String(urgency || "normal").slice(0, 40),
      question: q.slice(0, 1200),
      options: String(options || "").slice(0, 1200),
      context: String(context || "").slice(0, 1600),
    };
    try {
      mkdirSync(dirname(MATRIX_ESCALATIONS), { recursive: true });
      appendFileSync(MATRIX_ESCALATIONS, JSON.stringify(rec) + "\n");
      let heldGoal = null;
      if (MATRIX_V2 && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "matrix" && rec.goalId) {
        try {
          heldGoal = mutateGoalsState((goalState) => holdMatrixGoalForQuestion(goalState, { goalId: rec.goalId, questionId: id, now: rec.ts, actor: by }));
          if (heldGoal && heldGoal.ok) {
            appendOrgAudit({ ts: rec.ts, kind: "matrix-goal-waiting", id, goalId: rec.goalId, by, status: "waiting-for-matrix-answer" });
          } else if (heldGoal) {
            appendOrgAudit({ ts: rec.ts, kind: "matrix-goal-waiting-skipped", id, goalId: rec.goalId, by, reason: heldGoal.reason || "goal not held" });
          }
        } catch (e) {
          heldGoal = { ok: false, reason: String(e && e.message || e).slice(0, 240) };
          appendOrgAudit({ ts: rec.ts, kind: "matrix-goal-waiting-error", id, goalId: rec.goalId, by, reason: heldGoal.reason });
        }
      }
      appendOrgAudit({ ts: rec.ts, kind: "matrix-question", id, team: TEAM_ID, by, goalId: rec.goalId, benchmark: rec.benchmark, task: rec.task, urgency: rec.urgency, question: rec.question });
      console.log("[MATRIX-QUESTION] " + id + " " + rec.urgency + " by " + by + ": " + q.slice(0, 180));
      return {
        ok: true,
        id,
        goalHeld: !!(heldGoal && heldGoal.ok),
        goalHoldReason: heldGoal && !heldGoal.ok ? (heldGoal.reason || "") : "",
        message: "Question recorded. The Matrix supervisor can answer with `node omega-matrix.mjs answer --id " + id + " --answer \"...\"`."
      };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e).slice(0, 300) };
    }
  },
});

const matrixVerdictTool = tool({
  name: "matrix_verdict",
  description: "Record a durable Matrix maintenance verdict after evidence gathering. Use this for no-code-needed, already-fixed, resolved, superseded, configuration-only, or not-a-source-gap findings. It may close feedback/society-mutation goals, but it will not close standing mission or benchmark goals.",
  inputSchema: {
    verdict: "string",
    reason: "string",
    evidence: "string",
    goalIds: "string",
    questionIds: "string",
    status: "string",
  },
  execute: async ({ verdict, reason, evidence, goalIds, questionIds, status }, ctx) => {
    const by = (ctx && (ctx.callerId || ctx.memberName || (ctx.agent && (ctx.agent.id || ctx.agent.name)))) || "member";
    const clean = (value, max = 1000) => String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
    const splitIds = (value) => [...new Set(String(value || "").split(/[,;\s]+/).map((x) => clean(x, 180)).filter(Boolean))];
    const verdictText = clean(verdict, 120).toLowerCase();
    const reasonText = clean(reason, 2000);
    if (!verdictText) return { ok: false, reason: "verdict is required" };
    if (!reasonText) return { ok: false, reason: "reason is required" };
    const ts = new Date().toISOString();
    const id = "v-" + Date.now().toString(36) + "-" + createHash("sha1").update(verdictText + reasonText + process.pid + TEAM_ID).digest("hex").slice(0, 8);
    const currentMatrixGoalId = currentExecutingMatrixGoalId();
    const liveGoal = currentExecutingMatrixGoal();
    const requestedGoalIds = splitIds(goalIds);
    const targetGoalIds = requestedGoalIds.length
      ? requestedGoalIds
      : [currentMatrixGoalId || (liveGoal && liveGoal.id) || ""].filter(Boolean);
    const qids = splitIds(questionIds);
    const terminalStatus = clean(status || "", 80).toLowerCase();
    const closeStatus = terminalStatus || (/^(superseded|stale|duplicate)$/.test(verdictText) ? "superseded" : "completed");
    const shouldClose = /\b(no[-_ ]?code[-_ ]?needed|already[-_ ]?fixed|resolved|complete(?:d)?|superseded|stale|duplicate|configuration[-_ ]?only|not[-_ ]a[-_ ]source[-_ ]gap|not[-_ ]a[-_ ]code[-_ ]gap|operator[-_ ]decision[-_ ]needed)\b/.test(verdictText);
    if (shouldClose && targetGoalIds.length) {
      try {
        const sourceBlock = matrixSourceActuationCloseBlock(targetGoalIds);
        if (sourceBlock.blocked.length) {
          appendOrgAudit({
            ts,
            kind: "matrix-verdict-source-actuation-required",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            verdict: verdictText,
            goalIds: targetGoalIds,
            blockedGoalIds: sourceBlock.blocked,
          });
          return {
            ok: false,
            decision: "source-actuation-required",
            blockedGoalIds: sourceBlock.blocked,
            message: "This feedback goal requires a non-rejected source proposal before it can be closed. Last source status: " + (sourceBlock.reason || "no ready source proposal") + ". Call propose_source_patch with a reusable source/component diff, or ask_matrix with the exact external blocker.",
          };
        }
      } catch {}
    }
    if (shouldClose && targetGoalIds.length) {
      try {
        const goalState = loadJSON(GOALS_FILE, { goals: [] });
        const goalById = new Map((Array.isArray(goalState.goals) ? goalState.goals : []).filter(Boolean).map((g) => [clean(g.id, 180), g]));
        const terminalGoals = targetGoalIds.map((gid) => {
          const g = goalById.get(gid);
          const statusText = clean(g && g.status || "", 80).toLowerCase();
          return g && isMatrixGoalTerminalStatus(statusText) ? { id: gid, status: statusText } : null;
        }).filter(Boolean);
        if (terminalGoals.length && terminalGoals.length === targetGoalIds.length) {
          appendOrgAudit({
            ts,
            kind: "matrix-verdict-already-terminal",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            verdict: verdictText,
            goalIds: targetGoalIds,
            terminalGoals,
          });
          console.log("[MATRIX-VERDICT] already-terminal by " + by + " goals=" + targetGoalIds.join(",") + " verdict=" + verdictText);
          return {
            ok: true,
            alreadyClosed: true,
            verdict: verdictText,
            goalIds: targetGoalIds,
            terminalGoals,
            closed: [],
            protectedGoalIds: [],
            missing: [],
            closeOk: true,
            closeReason: "",
            message: "Matrix verdict skipped because target goal(s) are already terminal.",
          };
        }
      } catch {}
    }
    let closeResult = null;
    let protectedGoalIds = [];
    try {
      closeResult = mutateGoalsState((goalState) => {
        const goalById = new Map((Array.isArray(goalState.goals) ? goalState.goals : []).filter(Boolean).map((g) => [clean(g.id, 180), g]));
        const closableGoalIds = targetGoalIds.filter((gid) => {
          const g = goalById.get(gid);
          const kind = clean(g && g.kind, 80).toLowerCase();
          if (kind === "mission" || kind === "benchmark") {
            protectedGoalIds.push(gid);
            return false;
          }
          return !!gid;
        });
        if (!shouldClose || !closableGoalIds.length) {
          return { ok: false, reason: "no closable goals", state: goalState, closed: [], missing: [] };
        }
        return closeMatrixGoals(goalState, {
          ids: closableGoalIds,
          status: closeStatus,
          reason: reasonText,
          now: ts,
          actor: by,
        });
      });
    } catch (e) {
      closeResult = { ok: false, reason: String(e && e.message || e).slice(0, 300), closed: [], missing: [] };
    }
    const rec = {
      ts,
      id,
      kind: "verdict",
      team: TEAM_ID,
      matrixRole: process.env.OMEGA_ORG_MATRIX_ROLE || "",
      benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
      task: state.CURRENT_TASK && state.CURRENT_TASK.id,
      by,
      verdict: verdictText,
      status: closeStatus,
      goalIds: targetGoalIds,
      protectedGoalIds,
      questionIds: qids,
      reason: reasonText,
      evidence: clean(evidence, 1600),
      closed: closeResult && closeResult.closed ? closeResult.closed : [],
      missing: closeResult && closeResult.missing ? closeResult.missing : [],
      closeOk: !!(closeResult && closeResult.ok),
      closeReason: closeResult && !closeResult.ok ? (closeResult.reason || "") : "",
    };
    try {
      mkdirSync(dirname(MATRIX_ESCALATIONS), { recursive: true });
      appendFileSync(MATRIX_ESCALATIONS, JSON.stringify(rec) + "\n");
      for (const qid of qids) {
        appendFileSync(MATRIX_ESCALATIONS, JSON.stringify({
          ts,
          kind: "answer",
          id: qid,
          by,
          verdictId: id,
          answer: ("Matrix verdict " + verdictText + ": " + reasonText).slice(0, 1600),
        }) + "\n");
      }
      appendOrgAudit({
        ts,
        kind: "matrix-verdict",
        id,
        team: TEAM_ID,
        by,
        benchmark: rec.benchmark,
        task: rec.task,
        verdict: verdictText,
        goalIds: targetGoalIds,
        protectedGoalIds,
        closed: rec.closed,
        closeOk: rec.closeOk,
        closeReason: rec.closeReason,
      });
      console.log("[MATRIX-VERDICT] " + id + " " + verdictText + " by " + by + ": " + reasonText.slice(0, 180));
      return {
        ok: true,
        id,
        verdict: verdictText,
        closed: rec.closed,
        protectedGoalIds,
        missing: rec.missing,
        closeOk: rec.closeOk,
        closeReason: rec.closeReason,
        message: rec.closed.length
          ? "Matrix verdict recorded and closed " + rec.closed.length + " goal(s)."
          : "Matrix verdict recorded.",
      };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e).slice(0, 300) };
    }
  },
});

const matrixCloseFeedbackTool = tool({
  name: "matrix_close_feedback",
  description: "Close the current Matrix feedback/society-mutation goal when inspection shows no reusable source patch is needed. This is a minimal wrapper over matrix_verdict for no-code-needed, resolved, already-fixed, or superseded findings. Do not use it for standing mission/benchmark goals.",
  inputSchema: {
    verdict: "string",
    reason: "string",
    evidence: "string",
  },
  execute: async ({ verdict, reason, evidence }, ctx) => {
    const clean = (value, max = 1000) => String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
    const rawVerdict = String(verdict || "").trim() || "no-code-needed";
    const verdictText = /^(resolved|already[-_ ]?fixed|superseded|stale|duplicate|configuration[-_ ]?only|not[-_ ]?a[-_ ]?(?:source|code)[-_ ]?gap|no[-_ ]?code[-_ ]?needed)$/i.test(rawVerdict)
      ? rawVerdict
      : "no-code-needed";
    const closeStatus = /^(superseded|stale|duplicate)$/i.test(verdictText) ? "superseded" : "completed";
    const currentMatrixGoalId = currentExecutingMatrixGoalId();
    const liveGoal = currentExecutingMatrixGoal();
    const goalId = currentMatrixGoalId || (liveGoal && liveGoal.id) || "";
    if (goalId) {
      try {
        const goalState = loadJSON(GOALS_FILE, { goals: [] });
        const goal = (Array.isArray(goalState.goals) ? goalState.goals : []).find((g) => clean(g && g.id, 180) === goalId);
        const status = clean(goal && goal.status || "", 80).toLowerCase();
        if (isMatrixGoalTerminalStatus(status)) {
          const by = (ctx && (ctx.callerId || ctx.memberName || (ctx.agent && (ctx.agent.id || ctx.agent.name)))) || "member";
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "matrix-close-feedback-already-terminal",
            team: TEAM_ID,
            by,
            benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
            task: state.CURRENT_TASK && state.CURRENT_TASK.id,
            goalId,
            status,
            verdict: verdictText,
          });
          console.log("[MATRIX-CLOSE-FEEDBACK] already-terminal " + goalId + " status=" + status + " by " + by);
          return {
            ok: true,
            alreadyClosed: true,
            goalId,
            status,
            message: "Matrix feedback goal already terminal: " + status,
          };
        }
      } catch {}
    }
    return matrixVerdictTool.execute({
      verdict: verdictText,
      reason: String(reason || ""),
      evidence: String(evidence || ""),
      goalIds: goalId,
      questionIds: "",
      status: closeStatus,
    }, ctx);
  },
});
  return { proposeSourcePatchTool, askMatrixTool, matrixVerdictTool, matrixCloseFeedbackTool };
}
