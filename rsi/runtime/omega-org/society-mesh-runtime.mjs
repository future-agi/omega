export function createSocietyMeshRuntime(dependencies, state) {
  const {
    LIVE_REPO,
    TEAM_ID,
    appendOmegaDesignContextToInstructions,
    appendOrgAudit,
    arcVisibleTaskPrompt,
    buildOmegaDesignContext,
    normalizeRoleId,
    persistOrgMeshSnapshot,
    recordTaskLifecycleOrgan,
    roster,
    summarizeTaskCellMeshPlan,
    tool,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("society mesh runtime state is required");

function currentMeshRoster() {
  const ids = state.CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(state.CURRENT_ACTIVE_ROLE_SPEC.roleIds) && state.CURRENT_ACTIVE_ROLE_SPEC.roleIds.length
    ? state.CURRENT_ACTIVE_ROLE_SPEC.roleIds
    : roster;
  return ids.map(normalizeRoleId).filter((id) => id).filter((id, i, arr) => arr.indexOf(id) === i);
}

function persistCurrentMeshSnapshot(task = state.CURRENT_TASK) {
  try {
    if (!task || !state.meshBus) return null;
    return persistOrgMeshSnapshot({
      task: task.id || task,
      roster: currentMeshRoster(),
      stats: typeof state.meshBus.stats === "function" ? state.meshBus.stats() : {},
      messages: typeof state.meshBus.log === "function" ? state.meshBus.log() : [],
    });
  } catch {
    return null;
  }
}

function meshInboxSummary(roleId, limit = 12) {
  try {
    const inbox = state.meshBus && typeof state.meshBus.inbox === "function" ? state.meshBus.inbox(normalizeRoleId(roleId)).slice(-limit) : [];
    if (!inbox.length) return "";
    return "CURRENT MESH INBOX:\n" + inbox.map((m) => "- " + m.from + ": " + String(m.content || "").slice(0, 500)).join("\n");
  } catch {
    return "";
  }
}

function broadcastRoleFinding(fromRole, finding, { maxChars = 700 } = {}) {
  const from = normalizeRoleId(fromRole);
  const content = String(finding || "").replace(/\s+/g, " ").trim().slice(0, maxChars);
  if (!from || !content || !state.meshBus || typeof state.meshBus.send !== "function") return 0;
  let sent = 0;
  for (const to of currentMeshRoster()) {
    if (!to || to === from) continue;
    try { state.meshBus.send(from, to, content, { nodeFrom: state.CURRENT_TASK ? "task-cell:" + state.CURRENT_TASK.id : "task-cell", crossNode: false }); sent += 1; } catch {}
  }
  if (sent > 0) persistCurrentMeshSnapshot();
  if (/\[role-evidence\]/.test(content)) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "cell-role-evidence",
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        role: from,
        delivered: sent,
        artifactQueued: /artifact=queued/.test(content),
        candidateCount: Number((content.match(/candidates=(\d+)/) || [])[1] || 0),
        content: content.slice(0, 500),
      });
    } catch {}
    recordTaskLifecycleOrgan("task-cell-role-evidence", {
      point: "post-solve",
      outcome: sent > 0 ? "acted" : "evaluated",
      evidence: "role evidence summarized and published: role=" + from + " delivered=" + sent + " artifactQueued=" + /artifact=queued/.test(content) + " candidates=" + Number((content.match(/candidates=(\d+)/) || [])[1] || 0),
    });
  }
  return sent;
}

function sendTaskCellMeshMessages(plan, { kind = "cell-mesh", task = state.CURRENT_TASK } = {}) {
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  if (!messages.length || !state.meshBus || typeof state.meshBus.send !== "function") {
    recordTaskLifecycleOrgan("task-cell-mesh-protocol", {
      point: "post-solve",
      outcome: "evaluated",
      evidence: "mesh plan evaluated without sends: phase=" + String(plan && plan.phase || "") + " enabled=" + !!(plan && plan.enabled) + " plannedMessages=" + messages.length + " busAvailable=" + !!(state.meshBus && typeof state.meshBus.send === "function"),
    });
    return { delivered: 0, blocked: 0, messages: 0 };
  }
  try {
    if (typeof state.meshBus.register === "function") {
      state.meshBus.register([...(Array.isArray(plan.roles) ? plan.roles : []), ...messages.flatMap((m) => [m.from, m.to])].filter(Boolean).map(normalizeRoleId));
    }
  } catch {}
  let delivered = 0;
  let blocked = 0;
  for (const msg of messages) {
    const from = normalizeRoleId(msg && msg.from);
    const to = normalizeRoleId(msg && msg.to);
    const content = String(msg && msg.content || "").replace(/\s+/g, " ").trim().slice(0, 800);
    if (!from || !to || from === to || !content) continue;
    try {
      const row = state.meshBus.send(from, to, content, { nodeFrom: task ? "task-cell:" + task.id : "task-cell", crossNode: false });
      if (row && row.blocked) blocked += 1;
      else delivered += 1;
    } catch {}
  }
  try { appendOrgAudit({ ts: new Date().toISOString(), kind, benchmark: task && task.benchmark, task: task && task.id, team: TEAM_ID, plan: summarizeTaskCellMeshPlan(plan), delivered, blocked, meshStats: state.meshBus && typeof state.meshBus.stats === "function" ? state.meshBus.stats() : null }); } catch {}
  recordTaskLifecycleOrgan("task-cell-mesh-protocol", {
    point: "post-solve",
    outcome: "acted",
    evidence: "mesh plan evaluated and sent: phase=" + String(plan && plan.phase || "") + " plannedMessages=" + messages.length + " delivered=" + delivered + " blocked=" + blocked,
  });
  if (delivered > 0) persistCurrentMeshSnapshot(task);
  return { delivered, blocked, messages: messages.length };
}

function makeRoleMeshTools(fromRole) {
  const from = normalizeRoleId(fromRole);
  return [
    tool({
      name: "read_mesh",
      description: "Read recent peer messages addressed to your role in this task-cell society.",
      inputSchema: { limit: "number" },
      execute: async ({ limit } = {}) => {
        const n = Math.max(1, Math.min(50, Math.floor(Number(limit) || 12)));
        const messages = state.meshBus && typeof state.meshBus.inbox === "function" ? state.meshBus.inbox(from).slice(-n) : [];
        return {
          ok: true,
          role: from,
          messages: messages.map((m) => ({ from: m.from, to: m.to, content: String(m.content || "").slice(0, 1000), at: m.at })),
          stats: state.meshBus && typeof state.meshBus.stats === "function" ? state.meshBus.stats() : null,
        };
      },
    }),
    tool({
      name: "post_mesh",
      description: "Post a concise task-cell message to one peer role or to all active peer roles.",
      inputSchema: { target: "string", message: "string" },
      execute: async ({ target, message } = {}) => {
        const msg = String(message || "").replace(/\s+/g, " ").trim().slice(0, 1200);
        if (!msg) return { ok: false, reason: "message required" };
        const rawTarget = normalizeRoleId(target || "all");
        const targets = rawTarget === "all"
          ? currentMeshRoster().filter((id) => id !== from)
          : [rawTarget].filter((id) => id && id !== from);
        if (!targets.length) return { ok: false, reason: "no peer targets" };
        try { if (state.meshBus && typeof state.meshBus.register === "function") state.meshBus.register([from, ...targets]); } catch {}
        let delivered = 0;
        for (const to of targets) {
          try {
            const row = state.meshBus.send(from, to, msg, { nodeFrom: state.CURRENT_TASK ? "task-cell:" + state.CURRENT_TASK.id : "task-cell", crossNode: false });
            if (row && !row.blocked) delivered += 1;
          } catch {}
        }
        if (delivered > 0) persistCurrentMeshSnapshot();
        return { ok: delivered > 0, from, targets, delivered, stats: state.meshBus && typeof state.meshBus.stats === "function" ? state.meshBus.stats() : null };
      },
    }),
  ];
}

function omegaMemberMemoryPolicy(benchmark = "") {
  const bench = String(benchmark || "").trim();
  return {
    enabled: true,
    scopes: ["workspace", "agent", "session"],
    topK: 8,
    namespace: "omega-brain",
    sharedBlockIds: ["omega-brain", bench ? "omega-brain:" + bench : ""].filter(Boolean),
    writeUserMessages: false,
    writeAssistantMessages: false,
  };
}

function withOmegaMemberMemory(spec, benchmark) {
  logOmegaDesignContextStatus();
  const enriched = appendOmegaDesignContextToInstructions(spec || {}, {
    sourceRoot: LIVE_REPO,
    env: process.env,
  });
  return state.withArtifactProgressReliability({ ...enriched, memory: omegaMemberMemoryPolicy(benchmark) }, benchmark);
}

let _omegaDesignContextLogged = false;
function logOmegaDesignContextStatus() {
  if (_omegaDesignContextLogged || process.env.OMEGA_ORG_DESIGN_CONTEXT === "0") return;
  _omegaDesignContextLogged = true;
  try {
    const ctx = buildOmegaDesignContext({ sourceRoot: LIVE_REPO, env: process.env });
    console.log("[omega-org] DESIGN-CONTEXT " + (ctx.enabled ? "on" : "off") + " chars=" + (ctx.chars || 0) + " max=" + (ctx.maxChars || 0) + " requested=" + (ctx.requestedMaxChars || ctx.maxChars || 0) + " mode=" + (ctx.budgetMode || "unknown") + " windowTokens=" + (ctx.windowMaxTokens || 0) + " reason=" + (ctx.budgetReason || "unknown") + " sourceRoot=" + LIVE_REPO);
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "omega-design-context",
      enabled: !!ctx.enabled,
      chars: ctx.chars || 0,
      maxChars: ctx.maxChars || 0,
      requestedMaxChars: ctx.requestedMaxChars || ctx.maxChars || 0,
      budgetMode: ctx.budgetMode || "",
      windowMaxTokens: ctx.windowMaxTokens || 0,
      windowFraction: ctx.windowFraction || 0,
      adaptiveMaxChars: ctx.adaptiveMaxChars || 0,
      budgetReason: ctx.budgetReason || "",
      sourceRoot: LIVE_REPO,
    });
  } catch {}
}

function delegateTaskBrief(task, benchmark) {
  try {
    if (!task) return "";
    if (benchmark === "arc") return arcVisibleTaskPrompt(task);
    return state.briefText(task);
  } catch { return ""; }
}
  return { broadcastRoleFinding, delegateTaskBrief, makeRoleMeshTools, meshInboxSummary, sendTaskCellMeshMessages, withOmegaMemberMemory };
}
