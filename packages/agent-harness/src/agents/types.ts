import type { GoalStackSnapshot, MemoryEmbedder, ModelProvider, ModelStreamEvent, ModelUsage, OmegaModelPrice, OmegaSpend, RunOutput, ToolApprovalRequest, ToolDefinition, TraceEvent, TraceSink } from "@omega/core";
import type { HarnessRuntimeCompositionProvenance } from "../agent/runtime-composition.js";
import type { WorkspaceRetrievalOptions } from "./search.js";
import type { OmegaAgentBrowserOptions, OmegaAgentDelegationOptions, OmegaAgentDelegationRecord, OmegaAgentMcpOptions, OmegaAgentSandboxOptions, OmegaAgentSkillsOptions } from "./extension-types.js";
import type { OmegaAgentPendingApproval, OmegaAgentReconcileInput, OmegaAgentReconcileResult, OmegaAgentResume } from "./decision-types.js";
import type { OmegaAgentAskTool } from "./ask.js";
import type { OmegaAgentAskAgentsOptions } from "./ask-agents.js";
import type { OmegaAgentHandoffOptions, OmegaAgentHandoffRecord } from "./handoff-types.js";
export type * from "./handoff-types.js";
export type * from "./extension-types.js";
export type * from "./decision-types.js";
export type { OmegaAgentAskTool, OmegaAgentAskPrompt } from "./ask.js";

/** Local durability is the default; ephemeral explicitly keeps each invocation in memory only. */
export type OmegaAgentPersistence = "local" | "ephemeral";
/**
 * Without `sessionId`, a local handle continues its automatically generated `handle.sessionId`.
 * An explicit `sessionId` continues that conversation instead, without changing the handle's default.
 * Committed messages, todos and tool-result artifact references persist under
 * `<workspaceRoot>/.omega/agents/sessions/`. This is conversation continuation, NOT replay:
 * interrupted tool effects are never re-executed. With `persistence: "ephemeral"`, each invocation
 * is independent and cannot name a session; no conversation or battery state is persisted.
 * `model` selects a configured provider for this invocation only (including summaries and specialists).
 * Precedence: invocation > session > handle default. Resumes keep the suspended invocation's model. `outputTruncation` caps each answer at that many UTF-8 bytes, or `false` for none.
 */
export type OmegaAgentInput = string | { readonly task: string; readonly signal?: AbortSignal; readonly sessionId?: string; readonly model?: string; /** Caps each answer at this many UTF-8 bytes; `false` turns the cap off. */ readonly outputTruncation?: number | false }
  /** Durable approvals: continue a suspended named session with one decision per pending call. No new task. */
  | { readonly sessionId: string; readonly resume: OmegaAgentResume; readonly signal?: AbortSignal; readonly model?: string; /** Caps each answer at this many UTF-8 bytes; `false` turns the cap off. */ readonly outputTruncation?: number | false };
/** A local session's record of one run, whether its id was generated or explicitly supplied. */
export interface OmegaAgentSessionStatus {
  readonly id: string;
  /** Named sessions always persist locally under the explicit workspace; there is no silent in-memory fallback. */
  readonly persistence: "local";
  readonly semantics: "conversation-continuation";
  /** True only when this run's final state write succeeded. */
  readonly durable: boolean;
  readonly revision: number;
  /** Committed messages restored at the start of this run. */
  readonly restoredMessages: number;
  /** Committed messages stored after this run. */
  readonly messages: number;
  /**
   * `idle`: continuable. `interrupted`: a write tool started after the last committed turn, or a memory
   * write's outcome is unknown (it failed after it started, or core's tool timeout gave up on it; a later
   * turn commit does not clear that), so later runs are refused until reconciled. `unrecorded`: the final
   * write failed; the next open reports the run as interrupted. `suspended` (durable approvals): waiting for
   * decisions on `pendingApproval`; only a resume answering it may continue the session.
   */
  readonly execution: "idle" | "interrupted" | "unrecorded" | "suspended";
  readonly uncommittedTools: readonly string[];
}
export interface OmegaAgentCapability {
  readonly name: string;
  readonly status: "built-in" | "configured" | "unavailable";
  readonly detail: string;
}
export type OmegaAgentCapabilities = readonly OmegaAgentCapability[];
export type OmegaTodoStatus = "pending" | "in_progress" | "completed" | "blocked";
export interface OmegaTodoItem {
  readonly id: string;
  readonly title: string;
  readonly status: OmegaTodoStatus;
  readonly note?: string;
}
export interface OmegaAgentTodoState {
  readonly protocol: "omega-agent-todos/v1";
  readonly items: readonly OmegaTodoItem[];
}
/** Older turns are summarized by the configured model; every summary call counts against `maxModelCalls` and the deadline.
 * Input/window pressure can trigger before the configured thresholds, counting the prior summary and recent block.
 * A complete older span that cannot fit the helper input bound is refused, never truncated for summarization. */
export interface OmegaAgentCompactionOptions {
  /** Estimated prompt tokens (characters / 4, tool schemas included) at which older turns are summarized. Default with `compaction: true`, an options object or CLI `--compact`: 24,000. Default for the local session default (no `compaction` field): 80% of the selected model window, a ceiling: the window-pressure trigger (75% of the window less the summary output reserve) usually fires first. */
  readonly atTokens?: number;
  /** Transcript messages at which older turns are summarized. Default and upper bound: half of `maxSessionMessages`. */
  readonly atMessages?: number;
  /** Most recent messages kept verbatim after the summary. Default 8. */
  readonly keepRecentMessages?: number;
  /** Cap on one model-written summary, in characters. Default 6000. */
  readonly maxSummaryChars?: number;
  /** Optional additional ceiling on helper requests per invocation, successful or not; range 1..32.
   * When absent, helpers share `maxModelCalls` with primary requests, without a separate success cap. */
  readonly maxSummaryCalls?: number;
  /** Stop after this many consecutive paid attempts fail to shrink history. Default 2; range 1..8. */
  readonly maxConsecutiveFailures?: number;
}
/** Large tool results enter the transcript as an excerpt plus an id that `omega_expand` retrieves. */
export interface OmegaAgentOffloadOptions {
  /** Tool results longer than this many characters are offloaded. Default 6000. */
  readonly atChars?: number;
  /** Most stored outputs per session; the oldest are evicted first. Default 64. */
  readonly maxEntries?: number;
  /** Most bytes of stored outputs per session; the oldest are evicted first. Default 4000000. */
  readonly maxBytes?: number;
}
export interface OmegaAgentContextOptions {
  /** Local persistence enables summary compaction by default. `false` disables it; ephemeral runs require opt-in.
   * Only an own data property counts: an inherited or accessor value is read as `false` without calling the getter. */
  readonly compaction?: boolean | OmegaAgentCompactionOptions;
  /** `true` uses the defaults. Named sessions store full outputs under the session; independent runs keep them in memory. */
  readonly offload?: true | OmegaAgentOffloadOptions;
}
export type OmegaAgentMemoryRight = "read" | "write";
/**
 * The memory-gate contract: which named session may read or write which memory scope. Evaluated on
 * EVERY memory tool call, so a revoke takes effect at the next call. Hosts may supply their own.
 */
export interface OmegaAgentMemoryGate {
  evaluate(request: { readonly sessionId: string; readonly scope: string; readonly right: OmegaAgentMemoryRight }): { readonly allowed: boolean; readonly reason: string };
}
export interface OmegaAgentMemoryGrant { readonly sessionId: string; readonly scope: string; readonly rights: readonly OmegaAgentMemoryRight[] }
/** The default in-process gate: an explicit grant table owned by the host. */
export interface OmegaAgentMemoryGateController extends OmegaAgentMemoryGate {
  grant(grant: OmegaAgentMemoryGrant): void;
  revoke(request: { readonly sessionId: string; readonly scope: string }): boolean;
  grants(): readonly OmegaAgentMemoryGrant[];
}
/** Optional semantic ranking for memory_recall; never enabled by a process default. */
export interface OmegaAgentMemoryRetrievalOptions {
  /**
   * Host-supplied embedder: core's `MemoryEmbedder`, also type-exported by this entry.
   * Its non-empty id names the vector space and is pinned by a named session.
   * JSON-escaped identity plus all battery features must fit 4096 characters.
   * Auto-loaded skills reserve 32 names of 64 characters before reading disk.
   * Change id when changing model, dimensions or document/query convention.
   * The host implementation may use network; no provider is selected here.
   * A fail-soft embedder must implement embedMany and mark degraded results.
   */
  readonly embedder: MemoryEmbedder;
  /** Cosine weight added to the lexical score. Default 120; finite and greater than zero. */
  readonly embeddingWeight?: number;
}
/** One memory scope inside the explicit workspace, never shared across workspaces. */
export interface OmegaAgentMemoryOptions {
  /** 1-64 of A-Z, a-z, 0-9, '_' or '-'. Stored under `<workspace>/.omega/agents/memory/`. */
  readonly scope: string;
  /** Decides on every memory call whether the session may read or write the scope. `createOmegaAgentMemoryGate` builds one. */
  readonly gate?: OmegaAgentMemoryGate;
  /** Automatic first-run recall for background context and exposure metadata on stored notes. Metadata describes prior exposure in the run, not trust. Absent/false keeps explicit opt-in behavior and requires a gate. */
  readonly auto?: boolean;
  /** Most records in the scope. Default 500. */
  readonly maxRecords?: number;
  /** Longest record, in characters. Default 2000. */
  readonly maxRecordChars?: number;
  /** Opt in to evidence-first recall and wider per-intent windows when maxRecallResults is unset. @default false */
  readonly answerFromRecalledEvidence?: boolean;
  /** Most records one recall returns. Default 5, at most 10 when explicitly set; the opted-in answer arm may use a wider window when unset. */
  readonly maxRecallResults?: number;
  /**
   * Size cap of the scope's memory file, in bytes. Default 4000000. Checked on every write (a note that
   * could take the file past it is refused before anything is written) and at open (a scope already above
   * it, e.g. after lowering the cap, is refused until the cap is raised). Run policy, not session identity.
   */
  readonly maxBytes?: number;
  /**
   * Mask personal data (email addresses, phone numbers, card numbers) in a `memory_remember` note before it is
   * stored. Default true: the note is stored as `[REDACTED:<detector>]` and the tool result's `masked` names the
   * kinds masked (never the values), so the agent can tell the user. The `false` setting (CLI `--memory-no-redact-pii`) keeps
   * personal data as written; a note matching a configured secret detector is refused either way. Run policy, not session identity.
   */
  readonly redactPii?: boolean;
  /** Opt-in semantic recall. Absent: lexical recall exactly as before, even with a process-default embedder. */
  readonly retrieval?: OmegaAgentMemoryRetrievalOptions;
}
/** Why a run stopped on a limit, what it had committed and how to continue. */
export interface OmegaAgentBudgetExhaustion {
  readonly dimension: "model_calls" | "tool_calls" | "time" | "tokens" | "usd" | "capability";
  readonly limit: number;
  readonly used: number;
  /** Provider capability/pricing refusal or the canonical spend decision, when relevant. */
  readonly reason?: string;
  /** The durable boundary a named session kept; absent for independent runs. */
  readonly committed?: { readonly sessionId: string; readonly revision: number; readonly messages: number; readonly durable: boolean; readonly execution: OmegaAgentSessionStatus["execution"] };
  /** Write calls (files or memory) that returned success. */
  readonly completedWrites: readonly string[];
  /** Write calls that started without a successful result: their effect is unknown, never reported as done. */
  readonly uncertainWrites: readonly string[];
  readonly continuation: string;
}
/** A failed run retains its last committed transcript and exposes this machine-readable compaction stop. */
export interface OmegaAgentCompactionRefusal {
  /** Stable discriminator for an invocation stopped by compaction policy. */
  readonly code: "OMEGA_COMPACTION_REFUSED";
  /** The exhausted helper policy, unfit complete input, or unavailable retry budget. */
  readonly reason: "summary_call_limit" | "consecutive_failures" | "summary_input_limit" | "summary_unavailable";
  /** Summary requests dispatched in this invocation; successes are not refunded. */
  readonly summaryCalls: number;
  /** Consecutive paid attempts not adopted as smaller transcripts. */
  readonly consecutiveFailures: number;
  /** Explicit helper cap, or the shared model-call ceiling when no additional cap was configured. */
  readonly maxSummaryCalls: number;
  /** Failure-streak ceiling applied to this invocation. */
  readonly maxConsecutiveFailures: number;
}
export interface OmegaAgentContextStats {
  readonly compactions: number;
  readonly summarizerCalls: number;
  /** Provider-reported usage for metered summary responses in this invocation, excluding primary calls. */
  readonly summarizerUsage?: readonly ModelUsage[];
  readonly offloaded: number;
  readonly refusal?: OmegaAgentCompactionRefusal;
}
/** Process-local counters for the optional Agents telemetry switch and operator diagnostics. */
export interface OmegaAgentMetrics {
  readonly runs: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly approvals: number;
  readonly refusals: number;
  readonly budgetStops: number;
}
export type OmegaAgentEvent =
  | { readonly type: "start"; readonly sessionId: string; readonly persistence: OmegaAgentPersistence }
  | { readonly type: "model"; readonly turn: number; readonly event: ModelStreamEvent; readonly agent?: string }
  | { readonly type: "tool-start"; readonly turn: number; readonly tool: string; readonly callId: string; readonly agent?: string }
  | { readonly type: "tool-result"; readonly turn: number; readonly tool: string; readonly ok: boolean; readonly result: unknown; readonly agent?: string }
  /** Native one-way transfer. Subsequent model/tool events identify the active agent; no parent integration or implicit return. */
  | ({ readonly type: "handoff"; readonly action: "transferred" } & OmegaAgentHandoffRecord)
  /**
   * `agent` is set when a delegated specialist asks (the event comes from the shared approval gate, so it is
   * not wrapped in a `child` event). `decided` is set when a resume already holds the answer for this call.
   */
  | { readonly type: "approval"; readonly request: ToolApprovalRequest; readonly agent?: string; readonly decided?: boolean }
  | { readonly type: "todo"; readonly state: OmegaAgentTodoState }
  | { readonly type: "turn"; readonly turn: number }
  | { readonly type: "context"; readonly action: "compacted"; readonly when: "before-run" | "after-turn"; readonly turn: number; readonly messagesBefore: number; readonly messagesAfter: number; readonly estTokensBefore: number; readonly estTokensAfter: number }
  | { readonly type: "context"; readonly action: "compaction-skipped"; readonly turn: number; readonly reason: string }
  | { readonly type: "context"; readonly action: "offloaded"; readonly id: string; readonly tool: string; readonly chars: number }
  | { readonly type: "memory"; readonly action: "recall" | "write"; readonly scope: string; readonly sessionId: string; readonly allowed: boolean; readonly reason: string; readonly ids: readonly string[] }
  | { readonly type: "delegation"; readonly action: "started"; readonly agent: string; readonly callId: string; readonly depth: number; readonly task: string }
  | { readonly type: "delegation"; readonly action: "finished"; readonly record: OmegaAgentDelegationRecord }
  /** A delegated specialist's own model, tool and approval events, in the parent's stream. */
  | { readonly type: "child"; readonly agent: string; readonly callId: string; readonly depth: number; readonly event: OmegaAgentEvent }
  /** Durable approvals: a resumed run, before it continues the suspended turn with these decisions. */
  | { readonly type: "resumed"; readonly approvalId: string; readonly decisions: Readonly<Record<string, boolean>>; readonly turn: number }
  /** Durable approvals: the run stopped at a pending approval; its decision record and the session state are durable. */
  | { readonly type: "suspended"; readonly pendingApproval: OmegaAgentPendingApproval }
  /** Structured stop after side effects and durable state have settled. */
  | { readonly type: "budget"; readonly budget: OmegaAgentBudgetExhaustion }
  | { readonly type: "finish"; readonly result: OmegaAgentRunResult };
export type OmegaAgentRunStatus = "completed" | "canceled" | "failed" | "budget_exhausted" | "timed_out" | "suspended";
export interface OmegaAgentRunResult {
  /** Execution status, not task acceptance; todo disposition is bookkeeping only. */
  readonly status: OmegaAgentRunStatus;
  readonly output: string;
  /** Non-completed todos on a settled run, including optional/deferred items; never a retry/hold. */
  readonly todoCloseout?: {
    readonly kind: "unresolved";
    readonly remaining: readonly OmegaTodoItem[];
    readonly omitted: number;
  };
  /** The provider stopped the final answer at its output cap; output is partial, not a complete answer. */
  readonly outputTruncation?: RunOutput["outputTruncation"];
  /** The numeric turn cap forced finalization; successful finalization still has status "completed". */
  readonly stopReason?: RunOutput["stopReason"];
  /** Core's verdict on the delivered answer when a verifier was active (`RunOutput.verificationVerdict`); status is unchanged. */
  readonly verificationVerdict?: RunOutput["verificationVerdict"];
  readonly runId?: string;
  /** The durable session id, or a random correlation id for an explicit ephemeral invocation. */
  readonly sessionId: string;
  /** Requested storage mode; `session.durable` reports whether the final local write succeeded. */
  readonly persistence: OmegaAgentPersistence;
  /** Local-session persistence outcome; absent for ephemeral invocations or a run stopped before open. */
  readonly session?: OmegaAgentSessionStatus;
  /** Every model request of the run, summary calls and delegated specialists included. */
  readonly modelCalls: number;
  /** Planned tool calls of the run, delegated specialists included (one shared budget). */
  readonly toolCalls: number;
  readonly toolsUsed: readonly string[];
  readonly todos: OmegaAgentTodoState;
  readonly traceEvents: readonly TraceEvent[];
  readonly composition: HarnessRuntimeCompositionProvenance;
  readonly capabilities: OmegaAgentCapabilities;
  /** Cumulative counters for this handle, including the completed invocation. */
  readonly metrics: OmegaAgentMetrics;
  /** Present when compaction or offload is configured. */
  readonly context?: OmegaAgentContextStats;
  /** When a spend ceiling is configured: aggregate usage, including conservative unsettled reservations. Named sessions retain these totals across tasks and restarts. */
  readonly spend?: OmegaSpend;
  /** Present when the run stopped on a call, time, token, USD or required provider-capability limit. */
  readonly budget?: OmegaAgentBudgetExhaustion;
  /** With handoffs configured: the active agent at settlement, including a canceled/failed target. */
  readonly activeAgent?: string;
  /** Accepted native transfers this invocation, in order. Session transcripts retain native handoff calls/notes. */
  readonly handoffs?: readonly OmegaAgentHandoffRecord[];
  /** Present when subagents are configured: every delegation this run started, in order. */
  readonly delegations?: readonly OmegaAgentDelegationRecord[];
  /** Present when `status` is `suspended`: what waits for a decision and how to answer it. */
  readonly pendingApproval?: OmegaAgentPendingApproval;
  readonly error?: string;
}
/**
 * The callback can approve ONLY this request. No argument edits, remembered grants or auto-approval.
 * `"suspend"` (with `durableApprovals` and a named session, main agent or a delegated specialist) stops the run at this turn
 * instead of waiting in memory; anywhere else it is a denial.
 *
 * With the browser on, the callback also gets one request named `browser_page_content` when a page the model read held text
 * aimed at the agent and a page-changing call on that origin waits for an answer. A secret fill on a held origin is one
 * more request, named `browser_secret_fill`, when a host-built provider with `secretResolver` is mounted. The agents' browser has no `secretResolver`, so it does not offer `browser_type_secret`. With a host-built provider that has one, only a fill that is not consequential reaches the callback, because the agents set no `confirmConsequential`. Its `arguments` are `tool`, `origin` and
 * `kinds` (`["page-content"]`, or `["page-content-overflow"]` when the session's earlier flagged sites could not all be kept and every
 * page-changing call asks, or `["secret-fill"]` for a secret fill), and the context names the `agent` and `depth` of a delegated specialist's call. `"suspend"` refuses it, and
 * `durableApprovals` without a callback refuses it with no suspension.
 */
export type OmegaAgentApprovalHandler = (
  request: ToolApprovalRequest,
  context: { readonly sessionId: string; readonly signal: AbortSignal; readonly agent?: string; readonly depth?: number }
) => boolean | "suspend" | Promise<boolean | "suspend">;
export interface CreateOmegaAgentOptions {
  /** Required unless provider is injected. Never falls back to a paid model. */
  readonly model?: string;
  /** A model provider object, in place of `model`; its `id` becomes the model id. */
  readonly provider?: ModelProvider;
  /** Selectable providers, snapshotted at creation. `provider` or `model` still sets the default.
   * The default provider is included automatically; different providers may not share an id. */
  readonly providers?: readonly ModelProvider[];
  /** Absolute existing directory, explicitly chosen by the caller. */
  readonly workspaceRoot: string;
  /** Host-only opt-in to bounded search/glob v2; shared caps govern tools and workspace I/O. */
  readonly workspaceRetrieval?: WorkspaceRetrievalOptions;
  /**
   * Generate a session id per handle and persist on the first run. Ephemeral opts out of session/battery
   * storage; workspace tools still require their usual permissions.
   * @default "local"
   */
  readonly persistence?: OmegaAgentPersistence;
  /**
   * The main agent's instructions, in place of the default ones (work inside the workspace, plan with
   * omega_todo, writes need approval). Skill guidance and, in a named session, a session note follow them.
   */
  readonly instructions?: string;
  /** Decides each write, one exact call at a time. Without it, new write requests are denied unless `durableApprovals` is true for a named session: a main-agent request then suspends the session for a decision, and so does a delegated specialist's request when delegation is configured (unless `delegatedApprovals` is `"deny"`); a handoff target's request is still denied. With the browser on, the callback also receives one `browser_page_content` request (arguments `tool`, `origin` and `kinds`; `kinds` is `["page-content"]`, or `["page-content-overflow"]` when the session's earlier flagged sites could not all be kept and every page-changing call asks) when a page the model read held text aimed at the agent and the next page-changing call on that origin waits for an answer, and a `browser_secret_fill` request when a secret fill waits on a held origin and a host-built provider with `secretResolver` is mounted. The agents' browser has no `secretResolver`, so it does not offer `browser_type_secret`. With a host-built provider that has one, only a fill that is not consequential reaches the callback, because the agents set no `confirmConsequential`. The context names the `agent` and `depth` of a delegated specialist's call, `"suspend"` refuses it, and `durableApprovals` without a callback refuses it with no suspension. */
  readonly approval?: OmegaAgentApprovalHandler;
  /** Tool-bearing turns; core may request a final answer afterwards. Default 500; at most 1000. With only `maxModelCalls` set, defaults to min(500, maxModelCalls - 2), at least 1, so the last call is a forced final answer that fits under the call cap (with maxModelCalls 1 the run stops at the cap instead). Set maxTurns explicitly to change this. */
  readonly maxTurns?: number;
  /** Hard cap, including core's finalization calls. Default 600; at most 1000. With only `maxTurns` set, defaults to max(600, maxTurns + 2), at most 1000 (so maxTurns 999 or 1000 leaves no call for the final answer). */
  readonly maxModelCalls?: number;
  /** Cumulative named-session model-call cap, including summaries and specialists; nonnegative integer, 0 forbids calls. No session cap when absent; ignored for ephemeral runs. */
  readonly maxSessionModelCalls?: number;
  /** Cumulative named-session tool executions (including failed/canceled starts and specialists), not planned or denied calls. Positive safe integer; absent means no cap. Persisted across runs/resumes; ignored for ephemeral handles. A final answer may still complete at the cap. */
  readonly maxSessionToolCalls?: number;
  /** Aggregate input + output (including reasoning) ceiling across parent, specialists and summaries. Named sessions retain spent totals across tasks/restarts; independent runs start at zero. Requires a provider-owned hard estimator and output cap. */
  readonly maxTokens?: number;
  /** Aggregate USD ceiling using core pricing. Unpriced paid routes are refused before dispatch. Same lifetime as maxTokens; no default ceiling. */
  readonly maxUsd?: number;
  /** Authoritative exact physical-model prices per million tokens; absent uses core's built-in table. Requires maxTokens or maxUsd. Missing entries never fall back. */
  readonly priceTable?: Readonly<Record<string, OmegaModelPrice>>;
  /** Hard cap on planned tool calls, including rejected calls. Default 5000; 0 to 100000. */
  readonly maxToolCalls?: number;
  /** Per-run deadline including approvals. Default 14400000 ms (4 h); at most 86400000. */
  readonly maxDurationMs?: number;
  /**
   * Longest one tool call may run, from when its body starts (after approval). Default: the lower of 10000 ms
   * and `maxDurationMs`; at most `maxDurationMs`. A `memory_remember` it gives up on, even one only waiting for another
   * writer's lock, is an unknown outcome: the run never completes and the session is marked interrupted. The
   * memory scope lock's 10 s and store lock's 30 s "busy, nothing was written" refusals need a longer limit.
   */
  readonly toolTimeoutMs?: number;
  /** Tool calls of one turn that may run at once; writes still run one at a time. Default 2, at most 16. */
  readonly toolConcurrency?: number;
  /** Explicit sink; `OMEGA_AGENTS_TRACE=fi` is the only opt-in environment egress. */
  readonly trace?: TraceSink;
  /** Provider credential resolution only. Default {}; never passed to file tools. */
  readonly env?: NodeJS.ProcessEnv;
  /** Open todo cap; closed history is capped at twice this. Default 20. */
  readonly maxTodoItems?: number;
  /** Named sessions: hard cap on stored messages. A run that would exceed it is refused before dispatch; configure `context.compaction` to summarize well below it. Default 10000 (the ceiling), so a default run reaches its turn limit first. */
  readonly maxSessionMessages?: number;
  /** Named sessions: most bytes of stored session state, checked before parsing and before every write. Default 64000000 (the ceiling). */
  readonly maxSessionBytes?: number;
  /** Local sessions compact automatically. Output offload requires opt-in. */
  readonly context?: OmegaAgentContextOptions;
  /** Local persistence defaults to automatic memory in scope "default". false disables it; ephemeral has no default memory. */
  readonly memory?: OmegaAgentMemoryOptions | false;
  /** Opt-in native control-transfer targets, sharing this invocation's restrictions, budgets and cancellation. */
  readonly handoffs?: OmegaAgentHandoffOptions;
  /** Opt-in declared specialists and the `omega_delegate` tool. Absent: no delegation. */
  readonly delegation?: OmegaAgentDelegationOptions;
  /** Opt-in local skills (instructions only). Absent: no skills are loaded. */
  readonly skills?: OmegaAgentSkillsOptions;
  /** Opt-in local MCP servers, mounted per run. Absent: no MCP tools. */
  readonly mcp?: OmegaAgentMcpOptions;
  /** Opt-in `sandbox_shell` through an isolation backend. Absent: no shell of any kind. */
  readonly sandbox?: OmegaAgentSandboxOptions;
  /** The `browser_*` tools, each call approved on its own. Default `true`; `false` turns the browser off; an object sets its origins and headless mode. Without `allowedOrigins` the URL given to `browser_open` is refused unless it is a public http(s) URL (`file:`, loopback, private and link-local hosts are refused), and a call whose page lands on such a host is refused with its content dropped and the browser sent to `about:blank`. Without `allowedOrigins`, the launched Chromium sends every request, of any type and each redirect hop, through a local egress proxy that resolves the host itself and refuses a private, loopback, link-local, metadata, CGNAT or unique-local address or one of the machine's own interface addresses, so a public name that re-resolves to one is refused too. Limits: preconnect and `dns-prefetch` can make a lookup, which leaks a name and no data; a browser attached over CDP is not behind the proxy, and the provider's `refusePrivateAddresses` option throws when combined with an attached browser. With `allowedOrigins` set, a listed name that resolves to a private address is reached. */
  readonly browser?: boolean | OmegaAgentBrowserOptions;
  /**
   * Opt-in approvals recorded with the session for named sessions. A write the main agent or a delegated specialist asks for, with no
   * `approval` callback or one that returns `"suspend"`, suspends the session: the run returns `suspended`
   * with `pendingApproval`, and any process with the same configuration resumes it with `run({ sessionId,
   * resume })`. Part of the session's identity. Independent runs and native handoff targets never suspend; delegated specialists suspend unless `delegatedApprovals` is `"deny"`.
   */
  readonly durableApprovals?: boolean;
  /**
   * Opt-in questions a tool asks a person, each as a tool named `omega_ask_<name>`. A call suspends the durable run
   * with the question and answer schema; the resume carries the answer in `resume.answers`, validated against the
   * schema before the tool runs. Requires `durableApprovals: true`; part of the session's identity.
   */
  readonly ask?: readonly OmegaAgentAskTool[];
  /**
   * Opt-in: the main agent asks the agents of the host's directory with `ask_agent`, and collects slow answers with
   * `ask_agent_result`. Each asked agent answers in its own context, under its own approvals. When it stops at an approval
   * a person has to give, the ask surfaces as an `approval` event naming that agent; with `durableApprovals` the session
   * suspends at the ask call, and the resume's decision goes back to the asked agent. Part of the session's identity.
   */
  readonly askAgents?: OmegaAgentAskAgentsOptions;
  /**
   * Core's `actionFollowThrough` run option, passed to every run of the handle (handoff hops and delegated specialists included). Absent keeps
   * core's default, on as `{ maxContinuations: 1 }`; `false` turns it off. When on, a text-only answer to the user's reply
   * to an agent question that proposed an offered mutating tool (such as `workspace_edit`) is sent back once with a
   * follow-through note, one extra model call. Handoff hops and delegated specialist inputs are runtime continuations, not
   * user replies. `maxTokens` or `maxUsd` turns it off, because core skips the send-back under a hard spend budget.
   * `maxSessionModelCalls` or `maxSessionToolCalls` turns it off for a run (and its specialists) whose remaining session
   * allowance is below `maxModelCalls` or `maxToolCalls`, as core's room checks see only those. Any other value throws when the
   * handle is created: `TypeError` for a value that is not an object or `false`, `RangeError` for a bad `maxContinuations`.
   */
  readonly actionFollowThrough?: import("@omega/core").ActionFollowThroughPolicy | false;
}
export interface OmegaAgentHandle {
  readonly modelId: string;
  readonly workspaceRoot: string;
  /** Generated default session id, stable for this handle; undefined for explicit ephemeral mode. Persisted when the first run opens it. */
  readonly sessionId: string | undefined;
  /** Effective storage policy; a local session never silently falls back to ephemeral mode. */
  readonly persistence: OmegaAgentPersistence;
  readonly capabilities: OmegaAgentCapabilities;
  readonly composition: HarnessRuntimeCompositionProvenance;
  /** Cumulative process-local counters for this handle. */
  readonly metrics: OmegaAgentMetrics;
  /** Last invocation's todos: live state for independent runs, the last durably committed state for named sessions. */
  readonly todos: OmegaAgentTodoState;
  run(input: OmegaAgentInput): Promise<OmegaAgentRunResult>;
  /** Actual runtime events. Stop consuming (return/break) to cancel the invocation. */
  stream(input: OmegaAgentInput): AsyncIterable<OmegaAgentEvent>;
  /** Persist a configured model for subsequent runs; null restores the handle default. Refuses live runs and ephemeral handles. */
  setSessionModel(sessionId: string, model: string | null): Promise<void>;
  /**
   * Durable approvals: clear an `interrupted` session after the host inspected every effect it names. Nothing
   * is re-run; the next run continues the committed conversation. Refused by ephemeral handles.
   * A supplied `model` is validated, but reconciliation neither dispatches nor switches a model.
   */
  reconcile(input: OmegaAgentReconcileInput): Promise<OmegaAgentReconcileResult>;
  /** Cancel an active run and refuse subsequent invocations. */
  close(): Promise<void>;
}
export interface OmegaAgentToolBundle {
  readonly tools: readonly ToolDefinition[];
  readonly todoState: () => OmegaAgentTodoState;
  /** Exact restorable todo state: goal-stack snapshot plus the progress ordinal. */
  readonly todoSnapshot: () => { readonly ordinal: number; readonly goals: GoalStackSnapshot };
}

// Declared last, as a merged declaration, so that the lines the docs cite above keep their numbers.
export interface OmegaAgentCompactionRefusal {
  /** Why the latest unadopted summary attempt failed, when one did; status and code only, not the response body. */
  readonly lastFailure?: OmegaAgentCompactionFailure;
}
/**
 * An unadopted summary attempt: `provider_error` carries the HTTP status and the provider's error code when the error
 * holds them, `empty_summary` is an answer with no text, and `not_adopted` is a summary core did not take (for example
 * one that is not shorter than the span it replaces).
 */
export type OmegaAgentCompactionFailure =
  | { readonly kind: "provider_error"; readonly status?: number; readonly code?: string }
  | { readonly kind: "empty_summary" }
  | { readonly kind: "not_adopted" };
