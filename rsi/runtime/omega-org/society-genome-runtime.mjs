export function createSocietyGenomeRuntime(dependencies, state) {
  const {
    MATRIX_AGENT_ID,
    MATRIX_LINEAGE_ROSTER,
    ROLE_DEFS,
    TEAM_ID,
    appendOrgAudit,
    buildSocietyGenome,
    core,
    mandateById,
    roster,
    scoreSocietyGenomeCredit,
    societyTraceEvent,
    stableKeyHash,
    validateSocietyGenome,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("society genome runtime state is required");

function emitSocietyGenomeRuntimeAudit({ task = state.CURRENT_TASK, reason = "runtime", cellGenome = null } = {}) {
  try {
    const activeRoleIds = state.CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(state.CURRENT_ACTIVE_ROLE_SPEC.roleIds) && state.CURRENT_ACTIVE_ROLE_SPEC.roleIds.length
      ? state.CURRENT_ACTIVE_ROLE_SPEC.roleIds.map((id) => normalizeRoleId(id)).filter(Boolean)
      : roster.slice();
    const activeRoleDefs = { ...ROLE_DEFS, ...((state.CURRENT_ACTIVE_ROLE_SPEC && state.CURRENT_ACTIVE_ROLE_SPEC.roleDefs) || {}) };
    const taskKey = task && task.benchmark && task.id ? String(task.benchmark) + ":" + String(task.id) : "";
    const liveTools = state.forge && typeof state.forge.registeredTools === "function"
      ? state.forge.registeredTools().map((t) => ({ name: t && (t.name || (t.spec && t.spec.name)), description: t && (t.description || (t.spec && t.spec.description)) })).filter((t) => t.name)
      : [];
    const genome = buildSocietyGenome({
      id: "omega-society-g" + String(state.CURRENT_GENERATION || 0),
      generation: state.CURRENT_GENERATION,
      matrixId: MATRIX_AGENT_ID || "global-society",
      branchRef: state.CURRENT_BRANCH_REF,
      roleSpec: {
        roleIds: activeRoleIds,
        roleDefs: activeRoleDefs,
        candidates: activeRoleIds.map((id) => ({
          id,
          name: activeRoleDefs[id] && activeRoleDefs[id].name || id,
          capabilities: activeRoleDefs[id] && activeRoleDefs[id].capabilities || "",
          mandate: activeRoleDefs[id] && activeRoleDefs[id].mandate || "",
        })),
      },
      lineageRoster: MATRIX_LINEAGE_ROSTER,
      tools: liveTools,
      taskBatchTree: taskKey ? { activeKeys: [taskKey], currentKey: taskKey, nodes: [{ id: taskKey, kind: "task-cell", dependsOn: [] }] } : null,
      taskEcology: {
        currentKey: taskKey || null,
        batchKeys: taskKey ? [taskKey] : [],
        workboardKeys: [],
      },
      memoryPolicy: { scope: "shared+lineage", decay: "evidence-weighted", contaminationGuard: true },
    });
    const validation = validateSocietyGenome(genome);
    const trace = societyTraceEvent({
      genomeId: genome.id,
      task,
      organId: "society-cell-committee",
      action: "runtime-snapshot",
      evidenceKind: "audit",
      outcome: validation.valid ? "pass" : "fail",
    });
    const credit = scoreSocietyGenomeCredit([trace], { ok: validation.valid, skipped: false });
    const cellGenomeSummary = cellGenome ? {
      protocol: cellGenome.protocol,
      taskKey: cellGenome.taskKey,
      variants: Array.isArray(cellGenome.variants) ? cellGenome.variants.length : 0,
      assignments: Array.isArray(cellGenome.assignments) ? cellGenome.assignments.length : 0,
    } : null;
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "society-genome",
      protocol: genome.protocol,
      reason,
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      genomeId: genome.id,
      valid: validation.valid,
      errors: validation.errors || [],
      generation: genome.generation,
      fingerprint: genome.fingerprint,
      instanceFingerprint: genome.instanceFingerprint,
      snapshotFingerprint: genome.snapshotFingerprint,
      roles: genome.roles.length,
      organs: genome.organs.length,
      tools: genome.tools.length,
      topology: { nodes: genome.topology.nodes.length, edges: genome.topology.edges.length },
      taskEcology: genome.taskEcology,
      cellGenome: cellGenomeSummary,
    });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "society-genome-credit",
      protocol: genome.protocol,
      reason,
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: TEAM_ID,
      genomeId: genome.id,
      credit,
      eventId: trace.id,
    });
  } catch (e) {
    try { appendOrgAudit({ ts: new Date().toISOString(), kind: "society-genome-error", benchmark: task && task.benchmark, task: task && task.id, team: TEAM_ID, reason: String(e && e.message ? e.message : e).slice(0, 220) }); } catch {}
  }
}

// BENCHMARK-SPECIFIC ROLE MANDATES. The default ROLE_DEFS are ARC-shaped ("WRITE def solve(grid)", "analyze train
// pairs", "reproduces ALL train outputs") — which is nonsense for repo-repair (swe) and terminal (tb2) tasks. A SWE
// engineer told to write def solve(grid) never engages the actual pipeline (localize → patch → run the real tests →
// verify a fail→pass transition). Override per benchmark so each role does the RIGHT job for the task type.
const SWE_ROLE_MANDATES = {
  lead: "You LEAD this SWE-bench repo-repair team. Coordinate: localize the bug → write a MINIMAL source patch → VERIFY it in the real docker image via run_command (a real test must flip fail→pass) → submit ONE best, run_command-VERIFIED patch via propose_solution({patch}). Integrate members into the single best verified patch. Do NOT write def solve(grid) — this is repo repair, not ARC.",
  // TOOL HONESTY (2026-07-03 review fix): these mandates cited nonexistent tools
  // (find_files, reset_workspace) and claimed make_patch edits the host workspace — it edits a
  // THROWAWAY copy and queues the diff. A member following the old text tested unpatched code
  // and wasted turns on tool-not-found errors. Mandates now name only tools that exist
  // (list_dir/grep/read_file/make_patch/check_patch_applies/run_command) with true semantics.
  analyst: "LOCALIZE the root cause: use `grep`/`list_dir`/`read_file` on the repo checkout to find the EXACT file+function that must change (verify the file EXISTS — never a guessed path). If a REQUIRED INTERFACE is given, grep for each named symbol — the hidden tests import those exact names. Post the precise fix site + the failing behavior on the mesh.",
  engineer: "Write the SMALLEST correct unified-diff patch that fixes the root cause in SOURCE (never edit tests). Use `make_patch` for single edits — NOTE: it does NOT modify the checkout you read with `read_file`; it produces+queues a diff against the CLEAN base. For multi-file or stacked edits, maintain ONE cumulative unified diff and pass it EXPLICITLY as `patch` to run_command. run_command with `patch` omitted applies your most recently queued patch; `patch:'NONE'` runs the clean base (that IS your reset). COMPILE (go build / import / tsc) then run the repo's real test suite via run_command WITH your patch — iterate until a real test flips fail→pass. BEFORE your turn ends call propose_solution({patch}) with your best run_command-VERIFIED patch. A patch that only APPLIES or merely compiles is NOT verified.",
  re_performer: "Independently RE-DERIVE the fix by a DIFFERENT localization/approach than the engineer (do not trust their fix site). Write your OWN patch, run_command-verify it (real test fail→pass, passing YOUR patch explicitly via `patch`), and propose_solution({patch}) with it — a second diverse VERIFIED candidate is the point. run_command with `patch:'NONE'` runs the clean base commit when you need an untouched view.",
  red_teamer: "Try to BREAK the proposed patch: does it compile? does it break EXISTING tests (regression)? does it miss the required interface symbols? Run the broad test suite via run_command with the patch applied and report any failing/regressed test on the mesh so the engineer fixes it.",
  reviewer: "VERIFY the team's best patch actually fixes the bug: run_command the repo's real tests WITH the patch and confirm a genuine fail→pass with NO regressions and a clean compile. Ensure the FINAL proposed patch is the run_command-VERIFIED one, not merely the last or the one that only applies.",
};
function normalizeRoleId(roleId) {
  return String(roleId || "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

// mandate for (roleId, benchmark): benchmark-specific override if present, else current dynamic role, else default.
const mandateFor = (roleId, benchmark) => {
  const id = normalizeRoleId(roleId);
  if (benchmark === "swe" && SWE_ROLE_MANDATES[id]) return SWE_ROLE_MANDATES[id];
  const activeDef = state.CURRENT_ACTIVE_ROLE_SPEC && state.CURRENT_ACTIVE_ROLE_SPEC.roleDefs && state.CURRENT_ACTIVE_ROLE_SPEC.roleDefs[id];
  if (activeDef && activeDef.mandate) return activeDef.mandate;
  return mandateById.get(id) || (ROLE_DEFS[id] && ROLE_DEFS[id].mandate) || "";
};

// ── CURIOSITY ORGAN (core RuntimeCuriosity) ──────────────────────────────────
// The core modules already implement curiosity / intrinsic curiosity / runtime curiosity.
// Wire the active RSI runner to them as an ADVISORY, fail-soft organ: after each member
// turn we observe whether the action region made progress; on later turns the member sees
// a concise hint when repeated low-progress behavior should be explored away from.
const CURIOSITY_ENABLED = process.env.OMEGA_ORG_CURIOSITY !== "0";
const CURIOSITY_BY_KEY = new Map();
const CURIOSITY_HINT_BY_KEY = new Map();
const CURIOSITY_LAST_SIG_BY_KEY = new Map();

function curiosityKeyFor(task, assignee) {
  return [String(TEAM_ID || "0"), task && task.benchmark || "?", String(assignee || "member")].join(":");
}
function curiosityEngineFor(key) {
  if (!CURIOSITY_ENABLED || typeof core.RuntimeCuriosity !== "function") return null;
  let c = CURIOSITY_BY_KEY.get(key);
  if (!c) {
    const seed = parseInt(stableKeyHash(key).slice(0, 8), 16) || 1;
    c = new core.RuntimeCuriosity({
      baseSeed: seed,
      maxExperimentsPerTick: 1,
      learnabilityBand: [0.05, 0.7],
      minRewardForHint: Number(process.env.OMEGA_ORG_CURIOSITY_MIN_REWARD || 0.05),
    });
    CURIOSITY_BY_KEY.set(key, c);
  }
  return c;
}
function curiosityHintFor(task, assignee) {
  if (!CURIOSITY_ENABLED) return "";
  const h = CURIOSITY_HINT_BY_KEY.get(curiosityKeyFor(task, assignee));
  return h ? String(h).slice(0, 700) : "";
}
function observeCuriosityTurn({ task, assignee, subtaskId, toolNames, progressed }) {
  if (!CURIOSITY_ENABLED || !task) return;
  try {
    const key = curiosityKeyFor(task, assignee);
    const engine = curiosityEngineFor(key);
    if (!engine) return;
    const names = [...new Set((toolNames || []).map(String).filter(Boolean))].sort();
    const sig = [task.benchmark, subtaskId || "subtask", names.join("+") || "no-tools"].join(":").slice(0, 1200);
    const repeated = CURIOSITY_LAST_SIG_BY_KEY.get(key) === sig;
    CURIOSITY_LAST_SIG_BY_KEY.set(key, sig);
    const out = engine.observeTurn({
      turn: (engine.ticks || 0) + 1,
      toolSignature: sig,
      progressed: !!progressed,
      repeated,
      toolCount: names.length,
    });
    if (out && out.hint) {
      CURIOSITY_HINT_BY_KEY.set(key, out.hint);
      if (process.env.OMEGA_ORG_DEBUG) console.log("[CURIOSITY] " + task.benchmark + " " + task.id + " " + assignee + "/" + subtaskId + ": " + out.hint);
    } else {
      CURIOSITY_HINT_BY_KEY.delete(key);
    }
  } catch {}
}
  return { curiosityHintFor, emitSocietyGenomeRuntimeAudit, mandateFor, normalizeRoleId, observeCuriosityTurn };
}
