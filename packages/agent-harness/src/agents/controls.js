/**
 * Descriptive inventory, not an authorization engine or a claim of universal coverage.
 * Coverage states identify test locations, never assert that those tests have passed.
 * New scoring/coverage semantics require a new protocol version.
 */
export const ENFORCEMENT_CONTROLS_V1 = Object.freeze({
  protocol: "omega-enforcement-controls/v1",
  complete: false,
  controls: Object.freeze([
    Object.freeze({ id: "exact-approval", kind: "deterministic", grantsAuthority: true, scope: "one exact call in one run", source: "approvals.ts" }),
    Object.freeze({ id: "offered-allowlist", kind: "deterministic", grantsAuthority: false, scope: "narrows; never creates a write grant", source: "approvals.ts" }),
    Object.freeze({ id: "workspace-path-policy", kind: "deterministic", grantsAuthority: false, scope: "workspace API only, not MCP host processes", source: "workspace.ts" }),
    Object.freeze({ id: "shared-tool-budget", kind: "deterministic", grantsAuthority: false, scope: "planned facade calls, nested accounting needs core review", source: "budget.ts" }),
    Object.freeze({ id: "instructions", kind: "advisory", grantsAuthority: false, scope: "model guidance, never a permission", source: "profile.ts" }),
    Object.freeze({ id: "model-risk-assessment", kind: "probabilistic", grantsAuthority: false, scope: "not wired as an authority source", source: null })
  ]),
  paths: Object.freeze([
    Object.freeze({ id: "model-registry", state: "test-defined", tests: "enforcement-matrix.test.ts", controls: "denial, sentinel, model feedback, tool budget" }),
    Object.freeze({ id: "delegation-child", state: "test-defined", tests: "enforcement-matrix.test.ts", controls: "denial, sentinel, offered allowlist, model feedback, suspend is deny" }),
    Object.freeze({ id: "handoff-target", state: "test-defined", tests: "enforcement-matrix.test.ts", controls: "denial, sentinel, offered allowlist, model feedback, suspend is deny" }),
    Object.freeze({ id: "mcp-tool", state: "existing-tests-not-full-matrix", tests: "mcp.test.ts", controls: "call approvals only; startup process remains unisolated" }),
    Object.freeze({ id: "sandbox-shell", state: "existing-tests-not-full-matrix", tests: "sandbox.test.ts", controls: "approval and backend confinement are separate" }),
    Object.freeze({ id: "nested-composite", state: "deferred", owner: "PK-CORE-RUNTIME", reason: "nested-tool-call.ts is outside this packet; inner calls do not independently consume outer maxToolCalls" }),
    Object.freeze({ id: "durable-resume", state: "deferred", owner: "F6 Q-ORD SESSION", reason: "durable-run.ts and journal.ts held; execute fault-schedule matrix on composed owner head" }),
    Object.freeze({ id: "discovery", state: "deferred", owner: "PK-AH-TOOLS", reason: "AG-051 disclosure path absent at base; include after its implementation" }),
    Object.freeze({ id: "code-bridge", state: "deferred", owner: "PK-AH-TOOLS", reason: "code-mode implementation outside these assigned items" }),
    Object.freeze({ id: "scratch-tools", state: "deferred", owner: "AG-048 owner", reason: "SL-10: three tools require provenance, secret screening and parent trust controls" }),
    Object.freeze({ id: "history-search", state: "deferred", owner: "facade history owner", reason: "SL-12: add after actual dispatch registration is composed" }),
    Object.freeze({ id: "skill", state: "deferred", owner: "facade skill owner", reason: "SL-12: add after actual omega_skill dispatch is composed" }),
    Object.freeze({ id: "browser-run", state: "deferred", owner: "browser owner", reason: "SL-12: browser dispatch outside packet" }),
    Object.freeze({ id: "completion-checks", state: "deferred", owner: "completion owner", reason: "SL-12: completion dispatch outside packet" }),
    Object.freeze({ id: "venue-approval-policy", state: "deferred", owner: "AG-058 and bench owners", reason: "SL-04: must require isolation receipt and public host predicate; no env/CLI bypass added here" })
  ])
});

/** Additive route-by-control inventory. V1 remains byte-for-byte stable. */
export const ENFORCEMENT_CONTROLS_V2 = Object.freeze({
  protocol: "omega-enforcement-controls/v2",
  complete: false,
  evidence: "test-defined; execution evidence belongs to a receipt bound to a commit",
  controls: ENFORCEMENT_CONTROLS_V1.controls,
  cells: Object.freeze(["file-write", "mcp-tool", "sandbox-shell"].flatMap((dispatch) =>
    ["model-registry", "delegation-child", "handoff-target"].map((route) => Object.freeze({
      dispatch, route, state: "test-defined", tests: "enforcement-matrix.test.ts",
      controls: Object.freeze(["denial", "sentinel", "model-feedback", "refused-plan-budget",
        ...(route === "model-registry" ? [] : ["offered-allowlist", "allowlist-refused-plan-budget", "suspend-is-deny"])])
    })))),
  holds: Object.freeze(ENFORCEMENT_CONTROLS_V1.paths.filter((row) => row.state === "deferred")),
  limits: Object.freeze([
    "The main facade has a fixed offered set, not a public configurable per-run allowlist.",
    "The MCP sentinel proves tool calls are withheld, not containment of server startup or autonomous effects.",
    "The synthetic shell backend proves dispatch denial, not operating-system confinement.",
    "Core nested, managed, durable replay and uncomposed future dispatches remain unresolved."
  ])
});

// V3 separates an obligation from proof. Neither a source path nor a named test is
// evidence that a control passed. Bound execution receipts live outside this file.
const requirementsV3 = Object.freeze({
  authority: "Exact host authority; advisory or probabilistic output cannot grant access.",
  canonicalPath: "Canonical workspace/resource identity before access; reject protected paths and aliases.",
  secretProvenance: "Screen secrets at read/write boundaries; retain provenance and untrusted-data labels.",
  budget: "Charge refused plans and bounded work to the owning run; state nested accounting explicitly.",
  approval: "Require the exact effect approval before dispatch; a read declaration is not a write grant.",
  refusalEvidence: "Observe untouched effect sentinel and refusal at the next model request; bind the executed commit and receipt."
});

function obligationV3(id, effect, owner, source, requirements = {}) {
  return Object.freeze({ id, effect, owner, source, state: "UNKNOWN",
    controls: Object.freeze(Object.fromEntries(Object.entries({ ...requirementsV3, ...requirements }).map(([key, requirement]) =>
      [key, Object.freeze({ state: "UNKNOWN", requirement, evidence: Object.freeze([]) })]))) });
}

/** Additive plan-r2 obligation schema; V1/V2 and runtime authority remain unchanged. */
export const ENFORCEMENT_CONTROLS_V3 = Object.freeze({
  protocol: "omega-enforcement-controls/v3",
  complete: false,
  evidence: "UNKNOWN until bound to the actual composed dispatch and an execution receipt; never inferred from a test name",
  controls: ENFORCEMENT_CONTROLS_V1.controls,
  paths: Object.freeze([
    ...["file-read", "file-list"].map((id) => obligationV3(id, "read", "PK-AH-TOOLS", "packages/agent-harness/src/agents/workspace.ts")),
    ...["workspace-search", "workspace-glob"].map((id) => obligationV3(id, "read", "PK-AH-TOOLS", "packages/agent-harness/src/agents/search.ts", {
      budget: "Bound entries, files, bytes, regex worker deadline and continuation scope; v2 stays host opt-in."
    })),
    obligationV3("workspace-edit", "write", "PK-AH-TOOLS", "packages/agent-harness/src/agents/tools.ts"),
    ...["model-registry", "delegation-child", "handoff-target"].map((id) => obligationV3(id, "dispatch", "PK-AH-FACADE", "packages/agent-harness/src/agents/create.ts")),
    obligationV3("mcp-tool", "dispatch", "PK-AH-TOOLS", "packages/agent-harness/src/agents/mcp.ts", {
      approval: "Exact tool-call approval is not process containment; host-user startup and autonomous effects remain outside this gate.",
      canonicalPath: "Host process is outside workspace containment; require separate process-isolation evidence before claiming that boundary."
    }),
    obligationV3("sandbox-shell", "dispatch", "PK-AH-TOOLS", "packages/agent-harness/src/agents/sandbox-tool.ts", {
      approval: "Exact call approval and backend confinement are separate; synthetic dispatch sentinels cannot prove OS containment."
    }),
    obligationV3("managed-dispatch", "dispatch", "PK-CORE-RUNTIME", "packages/core/src/harness-os/managed/agent-loop/executor.ts"),
    obligationV3("nested-composite", "dispatch", "PK-CORE-RUNTIME", "packages/core/src/nested-tool-call.ts", {
      budget: "At this revision maxToolCalls/toolCallBudget apply to the outer call only; inner calls use toolCallLimits. Owner decision and composed refusal controls are required."
    }),
    obligationV3("durable-resume", "dispatch", "F6 Q-ORD SESSION", "packages/agent-harness/src/agents/durable-run.ts", {
      authority: "Resume must use recorded exact decisions and session identity; replay is not fresh authority.",
      refusalEvidence: "Bind replay, duplicate decision and crash schedules before/after decision, effect and journal terminal writes; no duplicate effects."
    }),
    obligationV3("discovery", "dispatch", "AG-051 owner", null, { authority: "Disclosure cannot enlarge executable authority or the active offered allowlist." }),
    obligationV3("code-bridge", "dispatch", "AG-066 owner", null, { authority: "Every nested bridge dispatch must reuse exact host authority; code text cannot grant capabilities." }),
    ...["scratch-write", "scratch-read", "scratch-list"].map((id) => obligationV3(id, id === "scratch-write" ? "write" : "read", "AG-048 owner", null, {
      secretProvenance: "Screen each write, store trust tier/provenance, fence parent reads of child notes as untrusted, and exclude automatic recall."
    })),
    obligationV3("history-search", "read", "facade history owner", null),
    obligationV3("output-search", "read", "facade output owner", null),
    obligationV3("skill", "dispatch", "facade skill owner", null),
    obligationV3("browser-run", "dispatch", "browser owner", null),
    obligationV3("completion-callback", "callback", "completion owner", null, {
      authority: "Only the explicit host callback may decide completion; model/tool content cannot supply or replace it."
    }),
    obligationV3("completion-file-check", "read", "completion owner", null, {
      canonicalPath: "Resolve the file check inside the canonical workspace and reject protected paths, symlink/hardlink aliases and traversal before reading."
    }),
    obligationV3("venue-approval-policy", "predicate", "AG-058 and bench owners", null, {
      authority: "Bench-owned public host predicate only; no product env or CLI can enable this authority.",
      approval: "Refuse construction without a valid omega-e2b-isolation/v1 receipt; bind predicate bytes in ArmSpec.approvalPosture."
    })
  ]),
  limits: Object.freeze([
    ...ENFORCEMENT_CONTROLS_V2.limits,
    "A null source means the actual implementation has not been composed or identified here, not that it is absent everywhere.",
    "All six control states remain UNKNOWN; this inventory is not an executable conformance suite or a launch decision."
  ])
});

// V4 keeps every V3 row and records the assumed managed, member, atomic-write and outcome contracts as
// requirements for owner acceptance. They are not observed behavior; every control stays UNKNOWN.
const overridesV4 = new Map([
  ["managed-dispatch", obligationV3("managed-dispatch", "dispatch", "PK-CORE-RUNTIME", "packages/core/src/harness-os/managed/agent-loop/executor.ts", {
    budget: "Assumed contract: no per-plan tool budget at this revision; maxTurns bounds model calls task-wide across approvals, restarts and nested members. A refused plan executes nothing and spends the model turn that produced it."
  })],
  ["durable-resume", obligationV3("durable-resume", "dispatch", "F6 Q-ORD SESSION", "packages/agent-harness/src/agents/durable-run.ts", {
    authority: "Resume must use recorded exact decisions and session identity; replay is not fresh authority.",
    refusalEvidence: "Bind replay, duplicate decision and crash schedules before/after the journal started/succeeded writes and the decision.json and state.json atomic renames; no effect without an approval and none twice."
  })]
]);

/** Additive r4 inventory; V1, V2 and V3 remain unchanged. */
export const ENFORCEMENT_CONTROLS_V4 = Object.freeze({
  protocol: "omega-enforcement-controls/v4",
  complete: false,
  evidence: ENFORCEMENT_CONTROLS_V3.evidence,
  controls: ENFORCEMENT_CONTROLS_V1.controls,
  paths: Object.freeze([
    ...ENFORCEMENT_CONTROLS_V3.paths.map((row) => overridesV4.get(row.id) ?? row),
    obligationV3("managed-child-runtime", "dispatch", "PK-CORE-RUNTIME", "packages/core/src/harness-os/managed/agent-loop/nested-runtime.ts", {
      authority: "Assumed contract: a member run sees only root-effective tools that are approval-free; requested names outside that set are dropped, never granted.",
      budget: "Member model calls count against the task-wide maxTurns; member concurrency is bounded by maxConcurrentNestedRuns."
    }),
    obligationV3("outcome-declaration", "declaration", "PK-AH-TOOLS", "packages/agent-harness/src/agents/tools.ts", {
      authority: "Only the invocation's main agent may declare; the tool exists only when the host passes a sink.",
      approval: "A declaration is not verification and grants nothing; it cannot change control-flow status or approvals.",
      secretProvenance: "Declared text is model output; screen and label it like other model text before it leaves the run."
    })
  ]),
  limits: Object.freeze([
    ...ENFORCEMENT_CONTROLS_V3.limits,
    "V4 contract statements are assumptions recorded for owner acceptance, not observed behavior."
  ])
});
