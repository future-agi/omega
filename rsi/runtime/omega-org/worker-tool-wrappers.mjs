export function createWorkerToolWrappers(dependencies, state) {
  const {
    TEAM_ID,
    agent,
    appendOrgAudit,
    appendToolForgeWitness,
    artifactProgressGuardDecision,
    classifyArtifactProgressTool,
    createProducerProofDelegateDisciplineState,
    createToolForgePreflightState,
    observeProducerProofDelegateToolCall,
    observeToolForgePreflightCall,
    observeToolForgePreflightResult,
    producerProofDelegateDisciplineAuditRow,
    toolForgePreflightAuditRow,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("worker tool wrapper state is required");

const ARTIFACT_PROGRESS_FAIL_FAST_TOOLS = [
  "list_dir",
  "grep",
  "read_file",
  "find_files",
  "run_command",
  "run_python",
  "terminal_exec",
  "web_search",
  "search_tools",
  "use_tool",
  "read_mesh",
  "post_mesh",
  "ask_matrix",
  "run_bash",
];

function artifactProgressGuardApplies(benchmark) {
  try {
    const decision = artifactProgressGuardDecision({
      benchmark,
      toolResult: { name: "terminal_exec", ok: true, content: {} },
      turn: 999,
      candidateCount: 0,
      env: process.env,
    });
    return decision && decision.enabled && decision.guarded;
  } catch { return false; }
}

function withArtifactProgressReliability(spec, benchmark) {
  if (!artifactProgressGuardApplies(benchmark)) return spec;
  const prior = spec && spec.spec && spec.spec.reliabilityPolicy && typeof spec.spec.reliabilityPolicy === "object"
    ? spec.spec.reliabilityPolicy
    : (spec && spec.reliabilityPolicy && typeof spec.reliabilityPolicy === "object" ? spec.reliabilityPolicy : {});
  const perTool = { ...(prior.perTool || {}) };
  for (const name of ARTIFACT_PROGRESS_FAIL_FAST_TOOLS) perTool[name] = "fail_fast";
  const reliabilityPolicy = { ...prior, perTool };
  if (spec && spec.spec && typeof spec.spec === "object") {
    return { ...spec, spec: { ...spec.spec, reliabilityPolicy } };
  }
  const { reliabilityPolicy: _ignoredReliabilityPolicy, ...agentOptions } = spec || {};
  const built = agent(agentOptions);
  return { ...built, spec: { ...built.spec, reliabilityPolicy } };
}

function toolNameOfDef(toolDef) {
  return String(
    (toolDef && (toolDef.name || toolDef.id)) ||
    (toolDef && toolDef.spec && (toolDef.spec.name || toolDef.spec.id)) ||
    ""
  );
}

async function executeToolDef(toolDef, args = {}) {
  const fn = toolDef && (toolDef.execute || (toolDef.spec && toolDef.spec.execute));
  if (typeof fn !== "function") throw new Error("tool has no executable function");
  return await fn(args);
}

const TOOL_FORGE_WITNESS_TOOLS = new Set(["search_tools", "use_tool", "forge_tool", "improve_tool"]);
function wrapToolsWithToolForgeWitness(tools, { benchmark = "", task = null, member = "", subtaskId = "" } = {}) {
  // Emits tool-call-witness rows through appendToolForgeWitness for real member calls.
  if (!Array.isArray(tools) || !tools.length) return tools;
  const wrapExec = (name, fn) => {
    if (typeof fn !== "function" || !TOOL_FORGE_WITNESS_TOOLS.has(name)) return fn;
    return async function toolForgeWitnessedTool(...args) {
      const startedAt = Date.now();
      try {
        const result = await fn.apply(this, args);
        const resultError = result && typeof result === "object" && result.error ? String(result.error).slice(0, 500) : "";
        appendToolForgeWitness({
          benchmark,
          task,
          member,
          source: "omega-org.member-tool-call",
          call: { toolName: name, result, error: resultError, durationMs: Date.now() - startedAt },
        });
        return result;
      } catch (e) {
        appendToolForgeWitness({
          benchmark,
          task,
          member,
          source: "omega-org.member-tool-call",
          call: { toolName: name, ok: false, error: String(e && e.message || e).slice(0, 500), durationMs: Date.now() - startedAt },
        });
        throw e;
      }
    };
  };
  return tools.map((toolDef) => {
    const name = toolNameOfDef(toolDef);
    if (!TOOL_FORGE_WITNESS_TOOLS.has(name)) return toolDef;
    let out = toolDef;
    if (typeof toolDef.execute === "function") {
      out = { ...out, execute: wrapExec(name, toolDef.execute) };
    }
    if (toolDef.spec && typeof toolDef.spec === "object" && typeof toolDef.spec.execute === "function") {
      out = { ...out, spec: { ...toolDef.spec, execute: wrapExec(name, toolDef.spec.execute) } };
    }
    return out;
  });
}

function wrapToolsWithToolForgePreflight(tools, { plan = null, benchmark = "", task = null, member = "", subtaskId = "" } = {}) {
  if (!plan || plan.active !== true || !Array.isArray(tools) || !tools.length) return tools;
  const state = createToolForgePreflightState(plan);
  const emit = (event, toolName = "", extra = {}) => {
    try {
      appendOrgAudit(toolForgePreflightAuditRow({
        plan,
        benchmark,
        task,
        member,
        subtaskId,
        event,
        toolName,
        denialCount: state.denials,
        searched: state.searched === true,
        decisionRequired: state.decisionRequired === true,
        ...extra,
      }));
    } catch {}
  };
  const wrapExec = (name, fn) => {
    if (typeof fn !== "function") return fn;
    return async function toolForgePreflightTool(...args) {
      const decision = observeToolForgePreflightCall(state, name);
      if (decision.action === "searched") emit("searched", name, { stage: "search" });
      if (decision.action === "satisfied") emit("satisfied", name, { stage: decision.stage || "" });
      if (decision.action === "block") {
        emit("blocked", name, { stage: decision.stage || "", reason: decision.reason, denialCount: decision.denialCount });
        return {
          ok: false,
          error: "tool-forge preflight required before " + name,
          hint: decision.stage === "decision"
            ? "You already searched. Now call use_tool for a relevant fit, forge_tool for a reusable missing pure helper, or improve_tool for an unhealthy archived tool. The gate will release after the small denial budget."
            : "Call search_tools first for a reusable capability. Then use_tool if a fit exists, forge_tool if a reusable pure helper is missing, or improve_tool if an archived tool is unhealthy.",
          protocol: plan.protocol,
        };
      }
      if (decision.action === "release") emit("released", name, { stage: decision.stage || "", reason: decision.reason, denialCount: decision.denialCount });
      const result = await fn.apply(this, args);
      const after = observeToolForgePreflightResult(state, name, result);
      if (after.action === "decision_required") {
        emit("decision-required", name, {
          stage: after.stage || "decision",
          reason: after.reason,
          resultToolCount: after.resultToolCount,
        });
      }
      if (after.action === "released") {
        emit("released", name, {
          stage: after.stage || "decision",
          reason: after.reason,
          resultToolCount: after.resultToolCount,
        });
      }
      return result;
    };
  };
  return tools.map((toolDef) => {
    if (!toolDef || typeof toolDef !== "object") return toolDef;
    const name = toolNameOfDef(toolDef);
    let out = toolDef;
    if (typeof toolDef.execute === "function") out = { ...out, execute: wrapExec(name, toolDef.execute) };
    if (toolDef.spec && typeof toolDef.spec === "object" && typeof toolDef.spec.execute === "function") {
      out = { ...out, spec: { ...toolDef.spec, execute: wrapExec(name, toolDef.spec.execute) } };
    }
    return out;
  });
}

function appendArtifactProgressGuardAudit({ benchmark, task, member, subtaskId, role, decision, toolName, phase } = {}) {
  try {
    const signal = {
      protocol: "omega-context-rot-signal/v0",
      kind: "plan_divergence",
      toolName: String(toolName || decision && decision.toolName || ""),
      turn: decision && decision.turn,
      disposition: "halt_needs_review",
      detail: "Inspection/verification loop exceeded the artifact-progress budget; halt this member so finalizer/integration can synthesize a gradeable artifact or public smoke proof.",
      evidence: decision,
    };
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "artifact-progress-guard",
      benchmark,
      task: task && task.id,
      team: TEAM_ID,
      member,
      subtaskId,
      role,
      phase,
      signal,
    });
  } catch {}
}

function wrapToolsWithArtifactProgressGuard(tools, { benchmark = "", task = null, member = "", subtaskId = "", role = "", cooperativeYield = false, getCandidateCount = null, getProofCount = null } = {}) {
  if (!artifactProgressGuardApplies(benchmark) || !Array.isArray(tools) || !tools.length) return tools;
  const state = { inspectionCalls: 0, verificationCalls: 0, scratchCalls: 0, artifactActions: 0, proofs: 0 };
  const liveCandidateCount = () => {
    let external = 0;
    try { if (typeof getCandidateCount === "function") external = Math.max(0, Math.floor(Number(getCandidateCount()) || 0)); } catch {}
    return Math.max(external, state.artifactActions + state.proofs);
  };
  const liveProofCount = () => {
    let external = 0;
    try { if (typeof getProofCount === "function") external = Math.max(0, Math.floor(Number(getProofCount()) || 0)); } catch {}
    return Math.max(external, state.proofs);
  };
  const wrapExec = (name, fn) => {
    if (typeof fn !== "function") return fn;
    return async function artifactProgressGuardedTool(...args) {
      const before = classifyArtifactProgressTool({ name, ok: true, content: {} }, { benchmark });
      if (before.category === "inspection" || before.category === "verification" || before.category === "scratch") {
        const decision = artifactProgressGuardDecision({
          benchmark,
          toolResult: { name, ok: true, content: {} },
          turn: before.category === "inspection" ? state.inspectionCalls + 1 : (before.category === "scratch" ? state.scratchCalls + 1 : state.inspectionCalls),
          verificationTurn: before.category === "verification" ? state.verificationCalls + 1 : state.verificationCalls,
          candidateCount: liveCandidateCount(),
          proofCount: liveProofCount(),
          cooperativeYield,
          env: process.env,
        });
        if (decision && decision.action === "halt-for-artifact-synthesis") {
          appendArtifactProgressGuardAudit({ benchmark, task, member, subtaskId, role, decision, toolName: name, phase: "pre-tool-deny" });
          throw new Error("artifact-progress-guard: inspection/verification budget exceeded before " + name + "; produce/edit an artifact or run producer smoke instead");
        }
      }
      const result = await fn.apply(this, args);
      const after = classifyArtifactProgressTool({ name, ok: !(result && result.ok === false), content: result }, { benchmark });
      if (after.category === "inspection") state.inspectionCalls += 1;
      else if (after.category === "verification") state.verificationCalls += 1;
      else if (after.category === "scratch") state.scratchCalls += 1;
      else if (after.category === "producer-proof") state.proofs += 1;
      else if (/artifact|candidate/.test(after.category)) state.artifactActions += 1;
      const postDecision = artifactProgressGuardDecision({
        benchmark,
        toolResult: { name, ok: !(result && result.ok === false), content: result },
        turn: after.category === "scratch" ? state.scratchCalls : state.inspectionCalls,
        verificationTurn: state.verificationCalls,
        candidateCount: liveCandidateCount(),
        proofCount: liveProofCount(),
        cooperativeYield,
        env: process.env,
      });
      if (postDecision && postDecision.action === "halt-for-artifact-synthesis") {
        appendArtifactProgressGuardAudit({ benchmark, task, member, subtaskId, role, decision: postDecision, toolName: name, phase: "post-tool-halt" });
        throw new Error("artifact-progress-guard: inspection/verification budget exceeded after " + name + "; produce/edit an artifact or run producer smoke instead");
      }
      return result;
    };
  };
  return tools.map((toolDef) => {
    const name = toolNameOfDef(toolDef);
    if (!name || !ARTIFACT_PROGRESS_FAIL_FAST_TOOLS.includes(name)) return toolDef;
    let out = toolDef;
    if (typeof toolDef.execute === "function") {
      out = { ...out, execute: wrapExec(name, toolDef.execute) };
    }
    if (toolDef.spec && typeof toolDef.spec === "object" && typeof toolDef.spec.execute === "function") {
      out = { ...out, spec: { ...toolDef.spec, execute: wrapExec(name, toolDef.spec.execute) } };
    }
    return out;
  });
}

function proofDelegateToolset(tools, requiredProofTool) {
  const required = String(requiredProofTool || "").trim();
  if (!required || !Array.isArray(tools)) return tools;
  const allowed = new Set([required, "terminal_exec", "write_file", "edit_file", "read_mesh", "post_mesh"]);
  return tools.filter((toolDef) => allowed.has(toolNameOfDef(toolDef)));
}

function wrapToolsWithProducerProofDelegateDiscipline(tools, { plan = null, benchmark = "", task = null, member = "", role = "" } = {}) {
  if (!plan || plan.active !== true || !Array.isArray(tools) || !tools.length) return tools;
  const state = createProducerProofDelegateDisciplineState(plan);
  const wrapExec = (name, fn) => {
    if (typeof fn !== "function") return fn;
    return async function producerProofDisciplinedTool(...args) {
      const decision = observeProducerProofDelegateToolCall(state, plan, name);
      if (decision && decision.action === "block") {
        try {
          appendOrgAudit(producerProofDelegateDisciplineAuditRow({
            benchmark,
            taskId: task && task.id,
            team: TEAM_ID,
            role,
            member,
            decision,
            event: "blocked-non-proof-tool",
          }));
        } catch {}
        return {
          ok: false,
          blocked: true,
          protocol: plan.protocol,
          error: "producer-proof delegate must call " + plan.requiredTool + " before more " + name,
          hint: "Call " + plan.requiredTool + " with a public behavioral check that exercises the current deliverable. Setup/repair budget is exhausted.",
          requiredTool: plan.requiredTool,
          reason: decision.reason,
        };
      }
      if (decision && decision.reason === "required-proof-tool-called") {
        try {
          appendOrgAudit(producerProofDelegateDisciplineAuditRow({
            benchmark,
            taskId: task && task.id,
            team: TEAM_ID,
            role,
            member,
            decision,
            event: "required-proof-tool-called",
          }));
        } catch {}
      }
      return await fn.apply(this, args);
    };
  };
  return tools.map((toolDef) => {
    const name = toolNameOfDef(toolDef);
    let out = toolDef;
    if (typeof toolDef.execute === "function") out = { ...out, execute: wrapExec(name, toolDef.execute) };
    if (toolDef.spec && typeof toolDef.spec === "object" && typeof toolDef.spec.execute === "function") {
      out = { ...out, spec: { ...toolDef.spec, execute: wrapExec(name, toolDef.spec.execute) } };
    }
    return out;
  });
}
  return { executeToolDef, proofDelegateToolset, toolNameOfDef, withArtifactProgressReliability, wrapToolsWithArtifactProgressGuard, wrapToolsWithProducerProofDelegateDiscipline, wrapToolsWithToolForgePreflight, wrapToolsWithToolForgeWitness };
}
