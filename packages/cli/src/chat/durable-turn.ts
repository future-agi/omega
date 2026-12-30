/**
 * W3-08 — Durable turns: resume-not-rerequest + provider failover (task-loop L3, Wave-3 moat).
 *
 * Two recovery moves layered on the W1-02 auto-retry loop, both PURE + tested here; the live
 * controller wires them at the submit seam and `turn-retry.ts` calls the decision between attempts.
 *
 *  1. PROVIDER FAILOVER (live, real). A *vendor brownout* — this vendor is rate-limiting us,
 *     overloaded, or its backend is 5xx/unavailable — is not fixed by re-requesting the SAME
 *     vendor. Inside the W1-02 clean window (no streamed text, no started tool) the turn instead
 *     fails over to an alternate CONFIGURED provider and re-runs there, with a receipt naming the
 *     switch. Safe because a clean-window re-run starts the turn from scratch: there is nothing to
 *     duplicate. Activates only when a second provider is actually configured.
 *
 *  2. RESUME FROM CHECKPOINT (scaffold; see CORE DELTA). The durable kernel's runtime journal
 *     (`omega-runtime-journal/v0`) records each succeeded tool step keyed by a run id, so a re-run
 *     with the SAME run id REPLAYS the succeeded tools instead of re-firing them — recovering PAST
 *     the W1-02 "no tools started" line. `decideTurnRecovery` returns a `resume` action when a real
 *     checkpoint exists (≥1 succeeded step). This module ships the decision, the honest receipt, the
 *     stable run-id, and the checkpoint reader as tested primitives; whether the LIVE turn path may
 *     safely ACT on `resume` is gated by the caller's `resumeReplaySafe` capability flag. Absent the
 *     capability the live path falls through to W1-02 exactly as the packet specifies.
 *
 * UPDATE (every-line L11): core's runtime journal is now content-addressed (`RuntimeToolJournalSequencer`:
 *   tool name + canonical arguments + occurrence, provider call ids ignored), so the hazard below is gone.
 *   Line-mode chat (`chat-command.ts`) passes `journal: { store, runId: durableTurnRunId(...) }` on every
 *   turn and replays succeeded tools on a transient re-run (tested end to end). The TUI live controller
 *   still passes `resumeReplaySafe: false`; flipping that flag is the TUI owner's change (the TUI is frozen).
 *
 * CORE DELTA (historical) — why resume shipped as a capability-gated scaffold:
 *   The runtime journal keys every tool step on the model-provided tool-call id. The house
 *   Vertex-Gemini stream assigns POSITIONAL ids (`call_0`, `call_1`, …) that RESET per model call
 *   (see `@omega/core` vertex-gemini-stream.ts). Two consequences make journal-backed replay unsafe
 *   to feed back into `runtime.run` today:
 *     (a) across multiple tool rounds in ONE turn the key `call_0` collides, so a later round's tool
 *         would replay an earlier round's result (a silent wrong-result / skipped-mutation hazard,
 *         even on a first attempt);
 *     (b) across a re-run the id only realigns if the model reproduces the identical tool sequence.
 *   Safe journal-backed resume needs CONTENT-ADDRESSED, per-round-unique step ids (name+args, not
 *   positional) in the core runtime journal. Until that lands the caller passes
 *   `resumeReplaySafe: false`, the journal is NOT threaded into `runtime.run`, and resume stays a
 *   tested-but-dormant path — no live receipt ever claims a resume that did not happen.
 */
import { isTransientModelError, modelErrorHttpStatus, modelStreamStalledEnvelopeOf } from "@omega/core";
import type {
  OmegaDurableTaskJournalStore,
  OmegaDurableTaskJournalStatus
} from "@omega/core";
import { isTransientChatError } from "./retry-policy.js";
import { contextWindowForModel } from "./tui/context-ledger.js";
import type { TuiModelOption } from "./tui/types.js";
import { ownField } from "../own-fields.js";

/** Epoch id the core runtime journal defaults to for tool steps. */
export const DURABLE_TURN_EPOCH_ID = "runtime" as const;

/**
 * A *vendor brownout* — a provider-side outage that failing over to a DIFFERENT vendor can fix:
 * this vendor throttling us (429/rate-limit), its account quota/usage limit exhausted (another
 * vendor's quota is independent), overloaded, or its backend is 5xx/unavailable/gateway errors.
 * Deliberately NARROWER than `isTransientChatError`: a purely local fault
 * (ECONNRESET/ENOTFOUND/EPIPE, a bare timeout) is not vendor-specific, so switching vendors would
 * not help — those stay same-provider W1-02 re-requests.
 */
const BROWNOUT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\brate.?limit/i,
  /\btoo many requests\b/i,
  /\boverloaded\b/i,
  /\bquota\b/i,
  /\b(?:usage|weekly|daily|monthly)[ -]?limit/i,
  /\b5\d\d\b/,
  /\b(?:temporarily|service) unavailable\b/i,
  /\bgateway (?:timeout|time-out|error)\b/i,
  /web server is returning/i
];

const MODEL_FAMILY_PATTERN = /\b(?:model|engine|deployment)\b.{0,80}\b(?:not found|not supported|unsupported|unknown|retired|deprecated)\b|\b(?:not found|not supported|unsupported|unknown|retired|deprecated)\b.{0,80}\b(?:model|engine|deployment)\b/i;
const TOOL_SCHEMA_PATTERN = /\b(?:tool|function)s?\b.{0,100}\bschema\b|\bschema\b.{0,100}\b(?:tool|function)s?\b/i;
const REQUEST_FIELD_PATTERN = /\b(?:request|body|payload)\s+(?:field|parameter)\b.{0,100}\b(?:tool|function|schema|tools?|functions?|tool_choice|response_format|json_schema)\b|\b(?:tool|function|schema|tools?|functions?|tool_choice|response_format|json_schema)\b.{0,100}\b(?:request|body|payload)\s+(?:field|parameter)\b|\b(?:invalid|unknown|unrecognized|unexpected|unsupported)\s+(?:request\s+)?(?:field|parameter)\b.{0,80}\b(?:tool|function|schema|tools?|functions?|tool_choice|response_format|json_schema)\b/i;

function errorText(error: unknown): string {
  const statusText = (["status", "statusCode", "httpStatus"] as const)
    .map((key) => error instanceof Error ? ownField(error, key) : undefined)
    .map((value) => typeof value === "number" || typeof value === "string" ? String(value) : "")
    .join(" ");
  return `${withoutStreamCounts(error instanceof Error ? error.message : String(error))} ${statusText}`;
}

/**
 * True when a provider rejected the selected model family rather than the user's request: a model
 * is unavailable/unsupported, or a 400 names the provider's tool schema/request field. These are
 * deterministic for this route, so retrying the same provider cannot repair them.
 */
export function isModelFamilyFailure(error: unknown): boolean {
  const text = errorText(error);
  return MODEL_FAMILY_PATTERN.test(text)
    || (/\b400\b/.test(text) && (TOOL_SCHEMA_PATTERN.test(text) || REQUEST_FIELD_PATTERN.test(text)));
}

/** True when the failure looks like THIS vendor is down/throttling — i.e. failover to another may help. */
export function isVendorBrownout(error: unknown): boolean {
  return BROWNOUT_PATTERNS.some((re) => re.test(errorText(error)));
}

/** Plain-words cause for the failover receipt (presentational — never forks the decision). */
export function brownoutReason(error: unknown): string {
  const text = errorText(error);
  if (isModelFamilyFailure(error)) {
    if (TOOL_SCHEMA_PATTERN.test(text)) return "tool schema rejected";
    if (REQUEST_FIELD_PATTERN.test(text)) return "request field rejected";
    return "model unavailable";
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) {
    return "rate limiting us";
  }
  if (/\bquota\b|\b(?:usage|weekly|daily|monthly)[ -]?limit/i.test(text)) {
    return "out of quota";
  }
  if (/\boverloaded\b/i.test(text)) {
    return "overloaded";
  }
  if (/\b(?:temporarily|service) unavailable\b/i.test(text)) {
    return "unavailable";
  }
  if (/\b5\d\d\b|\bgateway\b|web server is returning/i.test(text)) {
    return "returning server errors";
  }
  return "browning out";
}

export interface PickFailoverProviderInput {
  /** The merged provider registry (built-in vendors + user-declared), each flagged `configured`. */
  readonly options: readonly TuiModelOption[];
  /** The active canonical vendor. Failover must change vendor, not merely endpoint or model. */
  readonly currentVendor: string;
  /** Vendors already tried this turn — excluded so a multi-brownout turn cannot ping-pong. */
  readonly tried: ReadonlySet<string>;
  /** Current context tokens; candidates whose window cannot hold this are skipped. */
  readonly currentContextTokens?: number;
}

/**
 * Env name for the operator-configured provider failover chain: an ordered, comma-separated list
 * of `provider:model` pairs (e.g. `openrouter:openai/gpt-5.5,openrouter:qwen/qwen3-coder`). When
 * set, an automatic failover walks this chain IN ORDER before falling back to the registry pick
 * (`pickFailoverProvider`). Unset/empty keeps the registry-only behavior.
 */
export const OMEGA_BENCH_FAILOVER_ENV = "OMEGA_BENCH_FAILOVER" as const;

/** Explicitly permits a headless run to cross from subscription billing to a metered API-key route. */
export const ALLOW_METERED_FAILOVER_FLAG = "--allow-metered-failover" as const;

/** One ordered failover target: a vendor id plus the exact model to bind there. */
export interface ProviderFailoverChainEntry {
  readonly vendor: string;
  readonly model: string;
}

export type ProviderFailoverChainParse =
  | { readonly ok: true; readonly entries: readonly ProviderFailoverChainEntry[] }
  | { readonly ok: false; readonly reason: string };

const FAILOVER_CHAIN_VENDOR_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

/**
 * Parse the failover chain env value STRICTLY: every segment must be a non-empty
 * `provider:model` pair (the model half may itself contain `/` or `:` — only the first colon
 * separates). Any malformed segment rejects the WHOLE chain so a mistyped bench config fails
 * fast at startup instead of silently degrading to a partial chain.
 */
export function parseProviderFailoverChain(raw: string | undefined): ProviderFailoverChainParse {
  const text = (raw ?? "").trim();
  if (text.length === 0) return { ok: true, entries: [] };
  const entries: ProviderFailoverChainEntry[] = [];
  for (const segment of text.split(",")) {
    const trimmed = segment.trim();
    const separator = trimmed.indexOf(":");
    const vendor = separator === -1 ? "" : trimmed.slice(0, separator).trim().toLowerCase();
    const model = separator === -1 ? "" : trimmed.slice(separator + 1).trim();
    if (!FAILOVER_CHAIN_VENDOR_PATTERN.test(vendor) || model.length === 0) {
      return {
        ok: false,
        reason: `malformed provider:model segment ${JSON.stringify(segment)} in ${OMEGA_BENCH_FAILOVER_ENV}`,
      };
    }
    entries.push({ vendor, model });
  }
  return { ok: true, entries };
}

/**
 * Per-entry identity for the turn's tried set. Chain entries are keyed by vendor AND model (the
 * same vendor may appear twice with different models — a per-vendor key would strand the second),
 * while vendor-level exclusions (quarantines, registry picks) keep their plain-vendor keys.
 */
export function failoverChainEntryKey(entry: ProviderFailoverChainEntry): string {
  return `${entry.vendor.trim().toLowerCase()}${entry.model.trim()}`;
}

/** Resolve the context window for an automatic failover target. */
export function failoverContextWindow(option: Pick<TuiModelOption, "defaultModel" | "vendor">): number {
  return contextWindowForModel(option.defaultModel, undefined, option.vendor);
}

/** A target is only usable when its model window can carry the already-built prompt. */
function canHoldCurrentContext(model: string, vendor: string, currentContextTokens: number | undefined): boolean {
  return currentContextTokens === undefined
    || !Number.isFinite(currentContextTokens)
    || currentContextTokens <= 0
    || failoverContextWindow({ defaultModel: model, vendor }) >= currentContextTokens;
}

export interface PickFailoverChainCandidateInput {
  /** The parsed `OMEGA_BENCH_FAILOVER` chain, consulted in declared order. */
  readonly chain: readonly ProviderFailoverChainEntry[];
  /** The merged provider registry — a chain entry is eligible only when its vendor is configured. */
  readonly options: readonly TuiModelOption[];
  readonly currentVendor: string;
  /** The live model — an entry naming the exact active route is not a failover. */
  readonly currentModel: string;
  /** Current context tokens; candidates whose window cannot hold this are skipped. */
  readonly currentContextTokens?: number;
  /**
   * Vendor keys AND `failoverChainEntryKey` keys already tried this turn. A vendor key blocks the
   * entry only when it is NOT the current vendor: the current vendor is seeded into this set at
   * turn start, and a brownout of one model does not prove every model on that vendor is down.
   */
  readonly tried: ReadonlySet<string>;
  /** Session-level vendor keys whose credential was deterministically rejected — always excluded. */
  readonly quarantined?: ReadonlySet<string>;
  /** Privacy and managed-policy gates for automatic chain targets. */
  readonly env?: NodeJS.ProcessEnv;
  readonly currentOption?: TuiModelOption;
  readonly allowRemoteFailover?: boolean;
  readonly isProviderAllowed?: (vendor: string) => boolean;
}

/**
 * The first chain entry that is a genuine route change and still eligible: its vendor is a
 * configured, non-interactive (env/apiKey) registry provider — the same bar `pickFailoverProvider`
 * applies, so the chain can pin models but never smuggle in an unvalidated OAuth target — and the
 * entry was neither vendor-quarantined nor already tried this turn. Returns undefined once the
 * chain is exhausted; the caller then falls back to the registry pick.
 */
export function pickFailoverChainCandidate(
  input: PickFailoverChainCandidateInput,
): ProviderFailoverChainEntry | undefined {
  const currentVendor = input.currentVendor.trim().toLowerCase();
  const currentModel = input.currentModel.trim();
  return input.chain.find((entry) => {
    const vendor = entry.vendor.trim().toLowerCase();
    if (vendor === currentVendor && entry.model.trim() === currentModel) return false;
    if (input.quarantined?.has(vendor) === true) return false;
    if (input.tried.has(failoverChainEntryKey(entry))) return false;
    if (vendor !== currentVendor && input.tried.has(vendor)) return false;
    const option = input.options.find((candidate) => candidate.vendor.trim().toLowerCase() === vendor);
    return option !== undefined
      && failoverCandidateAllowed(input, option, true)
      && canHoldCurrentContext(entry.model, vendor, input.currentContextTokens);
  });
}

/** Environment controls for the chat route's privacy boundary. */
export const OMEGA_LOCAL_ONLY_ENV = "OMEGA_LOCAL_ONLY" as const;
export const OMEGA_ALLOW_REMOTE_FAILOVER_ENV = "OMEGA_ALLOW_REMOTE_FAILOVER" as const;

function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/**
 * Whether a chat's messages stay with a server of the person's own: Ollama and LM Studio by their name, with or without a
 * key variable, while no variable names another computer; and a provider they added that needs no key. The Claude CLI
 * sends them on.
 */
export function isLocalChatProvider(
  option: Pick<TuiModelOption, "vendor" | "via" | "credential"> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (option === undefined || option.credential === "local-cli") return false;
  if (option.via === "local") return true;
  return isLocalServerVendor(option.vendor) && ownServerHost(option.vendor, false, env) === undefined;
}

/** Automatic failover stays local under OMEGA_OFFLINE (no new network route) and under OMEGA_LOCAL_ONLY. */
export function localOnlyChatEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, "OMEGA_OFFLINE") || localOnlyModeOn(env);
}

export function remoteFailoverAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, OMEGA_ALLOW_REMOTE_FAILOVER_ENV);
}

export interface FailoverPolicyInput {
  readonly options: readonly TuiModelOption[];
  readonly currentVendor: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Managed policy callback; a false result excludes the target from automatic failover. */
  readonly isProviderAllowed?: (vendor: string) => boolean;
}

/** Explain why this route may not send a turn to a remote provider. */
export function remoteChatRouteBlockReason(input: {
  readonly option?: TuiModelOption;
  readonly env?: NodeJS.ProcessEnv; /** Where the messages go ({@link chatRouteAddress}). When it is known it decides, whatever the provider is called. */ readonly address?: string | undefined;
}): string | undefined {
  // OMEGA_OFFLINE only stops Omega's own background requests; a route the user chose still runs.
  const env = input.env ?? process.env;
  if (!localOnlyModeOn(env)) return undefined;
  if (input.address !== undefined) {
    if (isLocalModelAddress(input.address)) return undefined;
    return "Remote chat is disabled by local-only mode (OMEGA_LOCAL_ONLY=1). Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY.";
  }
  if (isLocalChatProvider(input.option, env)) return undefined;
  if (input.option !== undefined) {
    const vendor = input.option.vendor.trim().toLowerCase();
    if (vendor === "gateway") {
      const baseUrl = env.OMEGA_MODEL_BASE_URL?.trim() || (() => {
        const stored = loadGatewayAuth(env);
        return stored !== undefined ? gatewayCompletionsBaseUrl(stored.gatewayUrl) : undefined;
      })();
      if (localOnlyRemoteRefusal({ env, provider: "gateway", ...(baseUrl !== undefined ? { baseUrl } : {}) }) === undefined) {
        return undefined;
      }
    } else if (chatProviderVendor(vendor) === undefined && vendor !== "vertex" && vendor !== "bedrock") {
      const customDef = loadCustomProviders(env).find((added) => added.id.toLowerCase() === vendor);
      if (customDef !== undefined && localOnlyRemoteRefusal({ env, provider: customDef.id, baseUrl: customDef.baseUrl }) === undefined) {
        return undefined;
      }
    }
  }
  return "Remote chat is disabled by local-only mode (OMEGA_LOCAL_ONLY=1). Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY.";
}

function failoverCandidateAllowed(
  input: FailoverPolicyInput & { readonly currentOption?: TuiModelOption; readonly allowRemoteFailover?: boolean },
  option: TuiModelOption,
  allowSameVendor = false,
): boolean {
  const vendor = option.vendor.trim().toLowerCase();
  const currentVendor = input.currentVendor.trim().toLowerCase();
  if (
    !option.configured
    || (option.via !== "env" && option.authMode !== "apiKey")
    || (vendor === currentVendor && !allowSameVendor)
    || input.isProviderAllowed?.(vendor) === false
  ) return false;
  const env = input.env ?? {};
  if (localOnlyChatEnabled(env)) return staysOnOwnServer(option, env);
  return !isLocalChatProvider(input.currentOption, env)
    || input.allowRemoteFailover === true
    || remoteFailoverAllowed(env)
    || isLocalChatProvider(option, env);
}

/** The next configured alternate that cannot violate local-only or managed-provider policy, never one whose key may be for another service. */
export function pickFailoverProvider(
  input: PickFailoverProviderInput & FailoverPolicyInput & {
    readonly currentOption?: TuiModelOption;
    readonly allowRemoteFailover?: boolean;
  },
): TuiModelOption | undefined {
  const tried = new Set([...input.tried].map((vendor) => vendor.trim().toLowerCase()));
  return input.options.find(
    (option) => usableUnasked(option)
      && failoverCandidateAllowed(input, option)
      && !tried.has(option.vendor.trim().toLowerCase())
      && canHoldCurrentContext(option.defaultModel, option.vendor, input.currentContextTokens)
  );
}

/**
 * Whether an automatic target crosses the user's billing boundary. Subscription routes are not
 * priced per token, while env/API-key targets are the metered routes that may spend money.
 */
export function crossesPlanToMeteredFailover(input: {
  readonly sourceBilling: "plan" | undefined;
  readonly target: TuiModelOption;
}): boolean {
  return input.sourceBilling === "plan"
    && (input.target.via === "env" || input.target.authMode === "apiKey");
}

export type MeteredFailoverPermission = "allow" | "ask" | "deny";

/** Decide whether an automatic plan-to-metered switch may proceed, without touching the UI. */
export function meteredFailoverPermission(input: {
  readonly crossesBillingBoundary: boolean;
  readonly explicitOptIn: boolean;
  readonly headless: boolean;
  readonly canAsk: boolean;
}): MeteredFailoverPermission {
  if (!input.crossesBillingBoundary || input.explicitOptIn) return "allow";
  return input.headless || !input.canAsk ? "deny" : "ask";
}

/** The recovery action for a failed attempt, decided PURELY from the turn's trace + checkpoint state. */
export type TurnRecovery =
  | { readonly kind: "fail" }
  | { readonly kind: "rerequest" }
  | { readonly kind: "failover"; readonly provider: TuiModelOption; readonly reason: string }
  | { readonly kind: "resume"; readonly keptResults: number };

export interface TurnRecoveryInput {
  readonly error: unknown;
  /** True once Esc/Ctrl-C aborted the turn — never recover an aborted turn. */
  readonly aborted: boolean;
  /** True once the retry budget is spent — fall through to the classified error copy. */
  readonly budgetExhausted: boolean;
  /** True once ANY assistant narration streamed to the UI this turn (re-running would duplicate it). */
  readonly visibleTrace: boolean;
  /** Tools STARTED this attempt (the W1-02 no-trace tally). */
  readonly toolsStarted: number;
  /** Journaled SUCCEEDED tool steps for this turn's run id — the replayable checkpoint. */
  readonly checkpointCount: number;
  /** The configured alternate to fail over to on a brownout, if any (from `pickFailoverProvider`). */
  readonly failoverProvider?: TuiModelOption;
  /**
   * Whether the caller can SAFELY replay the journaled checkpoint back into the model loop. False
   * until the core runtime journal uses content-addressed step ids (see the CORE DELTA above); while
   * false a `resume` is never returned and the tools-started case keeps the W1-02 floor.
   */
  readonly resumeReplaySafe: boolean;
  /** Injectable transient classifier (defaults to the shared `isTransientChatError`). */
  readonly isTransient?: (error: unknown) => boolean;
}

/**
 * Decide how a failed attempt recovers. Ordering encodes the safety invariants:
 *   fail    — aborted, budget spent, or a fatal (non-transient) class → the classified error copy.
 *   fail    — visible narration already streamed → no core narration-replay yet, so a re-run would
 *             duplicate it; W1-02 falls through here too.
 *   resume  — a real checkpoint exists AND the caller vouches replay is safe → re-run the SAME run id
 *             so the succeeded tools replay instead of re-firing (recovers PAST the W1-02 line).
 *   fail    — a started-but-unsucceeded tool with no safe checkpoint → re-running would re-fire it;
 *             this is exactly the W1-02 `attemptLeftNoTrace()===false` floor.
 *   failover— clean W1-02 window + a vendor brownout + a configured alternate → switch provider.
 *   rerequest — clean W1-02 window, anything else transient → plain same-provider re-run (W1-02).
 */
export function decideTurnRecovery(input: TurnRecoveryInput): TurnRecovery {
  const transient = isModelFamilyFailure(input.error)
    || (input.isTransient ?? isTransientChatError)(input.error);
  if (input.aborted || input.budgetExhausted || !transient) {
    return { kind: "fail" };
  }
  if (input.visibleTrace) {
    return { kind: "fail" };
  }
  if (input.resumeReplaySafe && input.checkpointCount > 0) {
    return { kind: "resume", keptResults: input.checkpointCount };
  }
  if (input.toolsStarted > 0) {
    return { kind: "fail" };
  }
  if (input.failoverProvider !== undefined && (isVendorBrownout(input.error) || isModelFamilyFailure(input.error))) {
    return { kind: "failover", provider: input.failoverProvider, reason: brownoutReason(input.error) };
  }
  // A model the account cannot use fails the same way on a resend; only another vendor (above) can help.
  if (isModelUnavailableError(errorText(input.error))) return { kind: "fail" };
  return { kind: "rerequest" };
}

/**
 * Stable run id for a turn — identical across every retry attempt AND across a process re-submit of
 * the same session + turn, so the durable journal's succeeded steps are found on resume. This is the
 * value a caller would pass as `journal.runId` once safe replay is wired.
 */
export function durableTurnRunId(input: { readonly sessionId: string; readonly turn: number }): string {
  const session = input.sessionId.trim().length > 0 ? input.sessionId.trim() : "chat";
  return `chat-turn-${session}-${Math.max(0, Math.floor(input.turn))}`;
}

/** How many tool steps for `runId` reached `succeeded` in the durable journal — the resumable count. */
export async function countSucceededCheckpoints(
  store: OmegaDurableTaskJournalStore,
  runId: string,
  epochId: string = DURABLE_TURN_EPOCH_ID
): Promise<number> {
  const succeeded: OmegaDurableTaskJournalStatus = "succeeded";
  const records = await store.list({ taskId: runId, epochId, status: succeeded });
  return records.length;
}

/** Failover receipt — names the outgoing model, the honest cause, and the provider we switched to. */
export function formatFailoverReceipt(input: {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  /** Target window, shown when it is smaller than the active model's window. */
  readonly targetContextWindow?: number;
  readonly currentContextWindow?: number; readonly switchBack?: string; /** The model the person named, when the new one costs more. */ readonly dearerThan?: string;
}): string {
  const targetWindow = input.targetContextWindow;
  const currentWindow = input.currentContextWindow;
  const windowNote = targetWindow !== undefined
    && Number.isFinite(targetWindow)
    && targetWindow > 0
    && (currentWindow === undefined || targetWindow < currentWindow)
    ? ` (${Math.round(targetWindow / 1000)}k context window)`
    : "";
  return `⇄ failover — ${input.from} was ${input.reason}; switched to ${input.to}${windowNote}${input.dearerThan === undefined ? "" : `, which costs more than ${input.dearerThan}`}, re-running this turn${input.switchBack === undefined ? "" : ` · ${paidRouteStays(input.to, input.switchBack)}`}`;
}

/**
 * A failed alternate never becomes the session's new default route. `reason` is one label from
 * {@link describeFailoverFailure} (never the provider's own text, which can carry a key); without one the
 * receipt reads as it always has.
 */
export function formatFailoverRollbackReceipt(input: {
  readonly target: string;
  readonly restored: string;
  readonly reason?: string;
}): string {
  const why = input.reason !== undefined && input.reason.length > 0 ? ` (${input.reason})` : "";
  return `⇄ automatic failover to ${input.target} did not complete${why}; restored ${input.restored}`;
}

/** Resume receipt — emitted only when a real checkpoint (≥1 succeeded tool step) exists. */
export function formatResumeReceipt(keptResults: number): string {
  const n = Math.max(1, Math.floor(keptResults));
  return `↺ resumed from checkpoint — kept ${n} tool result${n === 1 ? "" : "s"}; continuing this turn`;
}

/**
 * Why an automatic failover target failed, as ONE label from a closed set — never the provider's own text,
 * which can echo a key, an account id or a request body. The rollback receipt names it:
 * "⇄ automatic failover to OpenRouter did not complete (key rejected); restored gpt-5.6-sol".
 */
export const FAILOVER_FAILURE_REASONS = Object.freeze({
  revoked: "sign-in revoked",
  keyRejected: "key rejected",
  accessDenied: "access denied",
  usageLimit: "usage limit reached",
  outOfCredit: "out of credit",
  noRoute: "no route to that model",
  timedOut: "timed out",
  overloaded: "overloaded",
  rateLimited: "rate limited",
  unavailable: "unavailable",
  serverError: "server error",
  unreachable: "provider unreachable",
  streamStalled: "stream stalled",
  safety: "blocked by the provider's safety policy",
  interrupted: "interrupted",
  superseded: "a newer turn took over",
  routeChanged: "the model was changed",
  noCredential: "no credential for it", signedOut: "you signed out of it",
  managedPolicy: "blocked by managed model policy",
  unknown: "unrecognized error",
} as const);

export type FailoverFailureReason = (typeof FAILOVER_FAILURE_REASONS)[keyof typeof FAILOVER_FAILURE_REASONS];

const NO_ROUTE_PATTERNS: readonly RegExp[] = [
  /\b404\b/,
  /\bnot[ _-]?found\b/i,
  /\bno endpoints?\b/i,
  /\bno (?:allowed )?providers?\b/i,
  /\bno route\b/i,
  /\bdoes not exist\b/i,
  /\bunknown model\b/i,
  /\bmodel_not_found\b/i,
  /\bunsupported model\b/i,
];

const TIMEOUT_PATTERNS: readonly RegExp[] = [
  /\btimed?[ _-]?out\b/i,
  /\btimeout\b/i,
  /\betimedout\b/i,
  /\b408\b/,
  /\b504\b/,
  /\bdeadline exceeded\b/i,
];

/** Classify the alternate's failure into one {@link FAILOVER_FAILURE_REASONS} label. Reads the error; prints none of it. */
export function describeFailoverFailure(error: unknown): FailoverFailureReason {
  if (error instanceof Error && error.name === "AbortError") return FAILOVER_FAILURE_REASONS.interrupted;
  const text = errorText(error);
  if (isRevokedOAuthError(text)) return FAILOVER_FAILURE_REASONS.revoked;
  if (isAuthError(text)) return FAILOVER_FAILURE_REASONS.keyRejected;
  if (/\b403\b|\bforbidden\b|\bpermission denied\b/i.test(text)) return FAILOVER_FAILURE_REASONS.accessDenied;
  if (isUsageLimitError(text)) return FAILOVER_FAILURE_REASONS.usageLimit;
  if (isQuotaError(text)) return FAILOVER_FAILURE_REASONS.outOfCredit;
  if (NO_ROUTE_PATTERNS.some((re) => re.test(text))) return FAILOVER_FAILURE_REASONS.noRoute;
  if (TIMEOUT_PATTERNS.some((re) => re.test(text))) return FAILOVER_FAILURE_REASONS.timedOut;
  if (/\boverloaded\b|\b529\b/i.test(text)) return FAILOVER_FAILURE_REASONS.overloaded;
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return FAILOVER_FAILURE_REASONS.rateLimited;
  if (/\b503\b|\b(?:temporarily|service) unavailable\b/i.test(text)) return FAILOVER_FAILURE_REASONS.unavailable;
  if (isStreamStallError(text)) return FAILOVER_FAILURE_REASONS.streamStalled;
  if (isNetworkError(text)) return FAILOVER_FAILURE_REASONS.unreachable;
  if (isSafetyRefusalError(text)) return FAILOVER_FAILURE_REASONS.safety;
  if (/\b5\d\d\b|web server is returning|\bbad gateway\b/i.test(text)) return FAILOVER_FAILURE_REASONS.serverError;
  return FAILOVER_FAILURE_REASONS.unknown;
}

/**
 * Why the live switch to a failover target was refused before any request was sent, as one label, or
 * undefined when nothing should be said (a newer turn or a manual switch superseded it and says its own).
 */
export function describeFailoverSwitchFailure(reason: string | undefined): FailoverFailureReason | undefined {
  const text = reason ?? "";
  if (/\bsuperseded\b/i.test(text)) return undefined; if (/\byou signed out of it\b/i.test(text)) return FAILOVER_FAILURE_REASONS.signedOut;
  if (/\bnot configured\b|\blog in\b|\bno (?:api )?key\b|\bmissing (?:api )?key\b/i.test(text)) {
    return FAILOVER_FAILURE_REASONS.noCredential;
  }
  if (/\bunknown model provider\b/i.test(text)) return FAILOVER_FAILURE_REASONS.noRoute;
  if (/\bmanaged (?:model )?policy\b|\bmanaged settings failed closed\b|\bblocked by managed settings\b/i.test(text)) {
    return FAILOVER_FAILURE_REASONS.managedPolicy;
  }
  return describeFailoverFailure(new Error(text));
}

/** The failover never bound its target (see {@link describeFailoverSwitchFailure}); the turn stays where it was. */
export function formatFailoverSkippedReceipt(input: {
  readonly target: string;
  readonly kept: string;
  readonly reason: string;
}): string {
  return `⇄ automatic failover to ${input.target} did not start (${input.reason}); staying on ${input.kept}`;
}

/** Whether a token of `model` costs more than one of `than` by the price list, in or out. An unknown price says no. */
export function costsMore(vendor: string, model: string, than: string): boolean {
  const rates = catalogRatesForVendor(vendor);
  const [now, before] = [rates[model], rates[than]];
  return now !== undefined && before !== undefined && now.slice(0, 2).some((rate, at) => rate > (before[at] ?? rate));
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import {
  isAuthError,
  isModelUnavailableError,
  isNetworkError,
  isQuotaError,
  isRevokedOAuthError,
  isSafetyRefusalError,
  isStreamStallError,
  isUsageLimitError,
} from "./auth-error-hint.js"; import { withoutStreamCounts } from "./stream-counts.js";

/** What to type to put the chat back on `vendor`'s `model`: `/model` reads a vendor id, then a model id. */
export function modelSwitchCommand(vendor: string, model: string): string {
  return `/model ${vendor} ${model}`;
}

/** The body of the card that asks before a chat leaves a subscription at its limit for a route billed per token. */
export function paidRouteCardDetail(target: string, switchBack: string): string {
  return (
    "The subscription route reached its usage limit. "
    + `If you switch, this message and every later one in this chat go to ${target}, an API-key route its provider may charge for. `
    + `The chat stays there until you type ${switchBack} to go back to the subscription.`
  );
}

function paidRouteStays(target: string, switchBack: string): string {
  return `every later message also goes to ${target}, which may charge for it; type ${switchBack} to go back to the subscription`;
}

/**
 * The error a failed model call is judged by when the chat chooses between ending the turn and asking another vendor.
 *
 * A vendor that limits the rate, is overloaded or answers with a server error is asked again first. `said` is that
 * earlier error of the same call. If the call then ends in another way (the vendor goes silent, the connection drops, a
 * refusal for another reason), the vendor's trouble is still the reason, and another vendor may answer. An error that is
 * not the vendor's, such as a spend limit, stays what it is.
 */
export function vendorTroubleOf(error: unknown, said: unknown): unknown {
  if (said === undefined || isVendorBrownout(error) || isModelFamilyFailure(error)) return error;
  const ofVendor = modelStreamStalledEnvelopeOf(error) !== undefined
    || isTransientModelError(error)
    || modelErrorHttpStatus(error) !== undefined;
  return ofVendor ? said : error;
}

/**
 * Whether Omega may move a chat to `option` by itself. A key found only under a name that other services use too
 * (`GOOGLE_API_KEY`) may not be for this provider, so only a provider the person `chose` is used with it.
 */
export function usableUnasked(
  option: Pick<TuiModelOption, "vendor" | "configured" | "sharedKey">,
  chose: readonly (string | undefined)[] = [],
): boolean {
  return option.configured && (option.sharedKey !== true || chose.includes(option.vendor));
}
import { catalogRatesForVendor } from "../connect/models-dev.js";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { ownServerHost } from "../connect/own-server-host.js";
import { gatewayCompletionsBaseUrl, loadGatewayAuth } from "../gateway-auth-store.js";
import { localOnlyRemoteRefusal } from "../local-only-guard.js";
import { chatProviderVendor } from "./provider-catalog.js";

/** Whether local-only mode is on: every value of `OMEGA_LOCAL_ONLY` but `0`, `false`, `no` and `off` turns it on. */
export function localOnlyModeOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[OMEGA_LOCAL_ONLY_ENV]?.trim().toLowerCase();
  return value !== undefined && value !== "" && !["0", "false", "no", "off"].includes(value);
}

/** Whether a model server at `address` is this computer or one of its private network, judged by the host of the parsed address. */
export function isLocalModelAddress(address: string): boolean {
  if (!URL.canParse(address.trim())) return false;
  const host = new URL(address.trim()).hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "0.0.0.0") return true;
  if (!host.includes(":")) return isPrivateIpv4(host);
  if (host === "::" || host === "::1" || /^(?:f[cd]|fe[89ab])/u.test(host)) return true;
  // An IPv4 address inside an IPv6 one: URL parsing writes ::ffff:127.0.0.1 as ::ffff:7f00:1.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (mapped === null) return false;
  const [high, low] = [Number.parseInt(mapped[1]!, 16), Number.parseInt(mapped[2]!, 16)];
  return isPrivateIpv4(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part) || Number(part) > 255)) return false;
  const [first, second] = [Number(parts[0]), Number(parts[1])];
  return first === 10 || first === 127 || (first === 169 && second === 254) || (first === 192 && second === 168)
    || (first === 172 && second >= 16 && second <= 31);
}

/**
 * The address the messages of a chat on `vendor` go to: the server a variable names in the provider's place, one's own
 * provider, or the provider itself. Undefined for a sign-in, which goes to its provider, and where nobody can tell.
 */
export function chatRouteAddress(
  vendor: string,
  authMode: TuiModelOption["authMode"],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const name = vendor.trim().toLowerCase();
  if (name === "gateway") return env.OMEGA_MODEL_BASE_URL?.trim() || undefined;
  const known = vendorForBackend(name);
  if (known === undefined) return loadCustomProviders(env).find(({ id }) => id.toLowerCase() === name)?.baseUrl;
  if (known === "openai-chatgpt" || authMode === "oauth") return undefined;
  const own = VENDOR_PROFILES[known].baseUrl;
  switch (known) {
    case "openai": return env.OPENAI_BASE_URL?.trim() || own;
    case "anthropic": return anthropicBaseUrlFromEnv(env) ?? own;
    case "azure": return env.AZURE_OPENAI_ENDPOINT?.trim() || undefined;
    case "ollama": return ollamaHostBaseUrl(env) ?? own;
    default: return own;
  }
}

/** Where the provider of a picker row would send. Beside a ChatGPT sign-in, a key in `OPENAI_API_KEY` is the one that is used. */
export function optionAddress(
  option: Pick<TuiModelOption, "vendor" | "authMode">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const usesKey = option.vendor === "openai" && Boolean(env.OPENAI_API_KEY?.trim());
  return chatRouteAddress(option.vendor, usesKey ? "apiKey" : option.authMode, env);
}

/** Whether a chat may go to `option` while nothing may leave this computer and its private network. */
function staysOnOwnServer(option: TuiModelOption, env: NodeJS.ProcessEnv): boolean {
  const address = optionAddress(option, env);
  return address === undefined ? isLocalChatProvider(option, env) : isLocalModelAddress(address);
}

/** Whether local-only mode refuses the route of a picker row, so that nothing chooses it by itself. */
export function localOnlyRefusesOption(option: Pick<TuiModelOption, "vendor" | "authMode">, env: NodeJS.ProcessEnv = process.env): boolean {
  return remoteChatRouteBlockReason({ env, address: optionAddress(option, env) }) !== undefined;
}

/**
 * Why local-only mode does not let a chat ask `provider`, or undefined when it may. The provider itself says where it
 * sends: the server a person added, else the key or sign-in it was built with; `vendor` counts where neither is known, as
 * for a local server without a key. Where nobody names one, the check that bound the chat has decided. The offline echo sends nothing.
 */
export function localOnlyProviderRefusal(
  provider: ModelProvider,
  vendor: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!localOnlyModeOn(env)) return undefined;
  const added = addedEndpointOf(provider), sent = providerCredential(provider);
  if (added === undefined && sent === undefined && provider.id === "echo") return undefined;
  const from = added ?? sent?.vendor ?? vendor;
  return from === undefined ? undefined : remoteChatRouteBlockReason({ env, address: chatRouteAddress(from, sent?.authMode, env) });
}

/** `fresh`, a wrapper that only the caller holds, sends nothing while there is a `refusal`. */
export function sendsNothingWhenRefused(fresh: ModelProvider, refusal: string | undefined): ModelProvider {
  if (refusal === undefined) return fresh;
  const refuse = (): never => {
    throw new RulesRefusedError({ what: `${refusal} Nothing was sent.`, inChat: "Choose a model on this computer with /model.", again: "Run this command again with a model on this computer." });
  };
  fresh.generate = async () => refuse();
  if (fresh.stream !== undefined) fresh.stream = async function* () { refuse(); };
  return fresh;
}
import type { ModelProvider } from "@omega/core";
import { addedEndpointOf } from "../connect/added-endpoint.js";
import { ollamaHostBaseUrl } from "../connect/ollama-host.js";
import { providerCredential } from "../connect/provider-credential.js";
import { anthropicBaseUrlFromEnv, VENDOR_PROFILES, vendorForBackend } from "../connect/vendor-metadata.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { RulesRefusedError } from "./rules-in-use.js";

/**
 * One call that may change something (a command, an edit, a message sent), written down before it runs. A process that ends
 * in the middle of it leaves the row open: nobody knows then whether the call took effect.
 */
export interface ToolClaim {
  readonly id: string;
  readonly session: string;
  readonly turn: number;
  /** The provider's id of the call. Some providers count from `call_0` again at every answer, so `id` tells two calls apart. */
  readonly callId: string;
  readonly tool: string;
  /** What it does, masked and cut, for the person. */
  readonly what: string;
  /** The tool and its arguments as one value that cannot be read back, to know the same call again. */
  readonly digest: string;
  readonly at: string;
}

export interface ToolClaimsOptions {
  /** The chat's own folder, which goes with the chat when it is deleted; undefined for a chat that keeps no files. */
  readonly folder: () => string | undefined;
  readonly session: () => string;
  /** Whether the tool may change something. */
  readonly changes: (tool: string) => boolean;
  /** What a call does, masked. */
  readonly describe: (call: ToolCall) => string;
  /** Said once when the claims cannot be written: a crash would then leave no trace of the call that ran. */
  readonly sayNotKept?: () => void;
  readonly isGone?: (owner: { readonly pid: number; readonly startedAt: string }) => boolean;
}

const CLAIMS_FILE = /^claims-[0-9a-f-]{36}\.jsonl$/u;
const LONGEST_WHAT = 160;
/** A disk that is busy does not hold up a tool for longer than this: the row is written by then, only not yet flushed. */
const FLUSH_MS = 250;
/** The answer of nobody to a call of a turn that ended a week ago is not waited for any longer. */
const CLAIM_KEPT_MS = 7 * 24 * 60 * 60_000;
const OWNER = { pid: process.pid, startedAt: new Date(Date.now() - Math.round(process.uptime() * 1_000)).toISOString() };

export const CLAIMS_NOT_KEPT =
  "The next steps cannot be written down beside the chat: the disk is full, or its folder is not writable. Omega works on. If it is cut off now, it cannot tell afterwards which command was running.";

/** The calls of a chat that may change something: what runs, what ran in this turn, and what a process that ended left open. */
export class ToolClaims {
  private file: string | undefined;
  private isBroken = false;
  private running: ToolClaim[] = [];
  /** What this turn has done, by digest. */
  private readonly done = new Set<string>();
  /** Set when a turn goes on after an outage: what it did before. A call that is new ends it, for from then on a repeat can be meant. */
  private before = new Set<string>();
  /** Left open by processes that ended, with the file of each, until the person says to run it again; and the ones that nobody was told of yet. */
  private left: { readonly claim: ToolClaim; readonly file: string; wasRead: boolean }[] = [];
  private untold = new Set<string>();

  constructor(private readonly options: ToolClaimsOptions) {}

  /** Writes down a call that is about to run. Resolves once it stands on the disk, or cannot. */
  async begin(call: ToolCall, turn: number): Promise<void> {
    if (!this.options.changes(call.name)) return;
    const digest = callDigest(call.name, call.arguments);
    if (!this.before.has(digest)) this.before = new Set();
    const claim: ToolClaim = {
      id: randomUUID(), session: this.options.session(), turn, callId: call.id ?? call.name, tool: call.name,
      what: cutWhat(this.options.describe(call)), digest, at: new Date().toISOString(),
    };
    this.running.push(claim);
    const written = this.write({ begin: claim, by: OWNER });
    if (written === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      new Promise<void>((done) => fdatasync(written, () => done())),
      new Promise<void>((done) => { timer = setTimeout(done, FLUSH_MS); }),
    ]);
    clearTimeout(timer);
    close(written, () => undefined);
  }

  /** The call has ended, well or not: its outcome is known. */
  settle(call: ToolCall): void {
    const callId = call.id ?? call.name, digest = callDigest(call.name, call.arguments);
    const same = (claim: ToolClaim): boolean => claim.callId === callId && claim.digest === digest;
    const claim = this.running.filter(same).at(-1);
    if (claim === undefined) return;
    this.running = this.running.filter((one) => one !== claim);
    this.done.add(claim.digest);
    const written = this.write({ end: claim.id });
    if (written !== undefined) close(written, () => undefined);
  }

  /** The calls that run now. */
  open(): readonly ToolClaim[] {
    return this.running;
  }

  /** Whether what a turn did can be told after a crash and after an outage. */
  isKept(): boolean {
    return !this.isBroken;
  }

  /** A turn begins: what the one before it did says nothing about a repeat any more. */
  beginTurn(): void {
    this.done.clear();
    this.before = new Set();
  }

  /**
   * The turn is over. With `processEnds` what still runs stays open for the next process; else the person stopped it here and
   * sees that. `personRead`: a person has read what earlier processes left open, so the next start does not tell it again. It still asks.
   */
  endTurn(turn: number, { processEnds, personRead }: { readonly processEnds: boolean; readonly personRead: boolean }): void {
    if (!processEnds) this.running = this.running.filter((claim) => claim.turn !== turn);
    if (this.running.length === 0) { // each has its end in the file, so the file says nothing
      this.remove(this.file);
      this.file = undefined;
    }
    if (!personRead) return;
    for (const one of this.left) {
      if (one.wasRead || this.untold.has(one.claim.id)) continue;
      one.wasRead = true;
      this.append(one.file, { read: one.claim.id });
    }
  }

  /** What processes that ended left open in this chat and nobody was told yet. */
  look(): readonly ToolClaim[] {
    const folder = this.options.folder();
    if (folder === undefined) return [];
    let names: readonly string[];
    try {
      names = readdirSync(folder).filter((name) => CLAIMS_FILE.test(name));
    } catch {
      return []; // the chat has no folder yet
    }
    const isGone = this.options.isGone ?? processIsGone, found: ToolClaim[] = [];
    for (const name of names) {
      const file = path.join(folder, name);
      if (file === this.file || this.left.some((one) => one.file === file)) continue;
      const { owner, open, read } = readClaims(file);
      if (owner !== undefined && !isGone(owner)) continue; // another window is at it
      if (open.length === 0) this.remove(file);
      for (const claim of open) {
        this.left.push({ claim, file, wasRead: read.has(claim.id) });
        if (read.has(claim.id)) continue;
        this.untold.add(claim.id);
        found.push(claim);
      }
    }
    return found;
  }

  /** What the model is told with the next message, once. */
  noteForModel(): string | undefined {
    const told = this.left.filter(({ claim }) => this.untold.has(claim.id));
    if (told.length === 0) return undefined;
    this.untold = new Set();
    return [
      "Omega ended while the following was running. The outcome is unknown: each may have taken effect, wholly or in part. None was run again.",
      ...told.map(({ claim }) => `- ${claim.tool}: ${claim.what}`),
      "Do not run any of them again, also not in other words, before you have looked whether it took effect. Say to the user what you found.",
    ].join("\n");
  }

  /** The call that a process left open and that this one would run a second time. */
  unknownFor(tool: string, args: unknown): ToolClaim | undefined {
    const digest = callDigest(tool, args);
    return this.left.find(({ claim }) => claim.digest === digest)?.claim;
  }

  /** The person said to run it again. */
  runAgain(claim: ToolClaim): void {
    const file = this.left.find((one) => one.claim.id === claim.id)?.file;
    this.left = this.left.filter((one) => one.claim.id !== claim.id);
    if (file === undefined) return;
    if (this.left.some((one) => one.file === file)) this.append(file, { end: claim.id }); else this.remove(file);
  }

  /** The turn goes on after an outage: what it has done is not done a second time by a model that begins anew. */
  resume(): void {
    this.before = new Set(this.done);
  }

  /** Whether this turn did exactly this before the outage, and nothing new since. */
  didBefore(tool: string, args: unknown): boolean {
    return this.before.has(callDigest(tool, args));
  }

  private write(row: object): number | undefined {
    if (this.isBroken) return undefined;
    try {
      if (this.file === undefined) {
        const folder = this.options.folder();
        if (folder === undefined) return undefined;
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        this.file = path.join(folder, `claims-${randomUUID()}.jsonl`);
      }
      const fd = openSync(this.file, "a", 0o600);
      writeSync(fd, `${JSON.stringify(row)}\n`);
      return fd;
    } catch {
      this.isBroken = true;
      this.options.sayNotKept?.();
      return undefined;
    }
  }

  /** Adds a row to the file of a process that ended. When it cannot be written, the next start says it once more. */
  private append(file: string, row: object): void {
    try {
      appendFileSync(file, `${JSON.stringify(row)}\n`);
    } catch { /* see above */ }
  }

  private remove(file: string | undefined): void {
    try {
      if (file !== undefined) rmSync(file, { force: true });
    } catch { /* it is looked at again at the next start */ }
  }
}

/** The rows of a claims file: whose it is, which calls have no end, and which of them a person has read of. A line that a crash cut off is passed over. */
function readClaims(file: string): { readonly owner?: { readonly pid: number; readonly startedAt: string }; readonly open: readonly ToolClaim[]; readonly read: ReadonlySet<string> } {
  const open = new Map<string, ToolClaim>(), seen = new Set<string>();
  let owner: { readonly pid: number; readonly startedAt: string } | undefined;
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { /* another window has read it and taken it away */ }
  for (const line of text.split("\n")) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row !== "object" || row === null) continue;
    const { begin, by, end, read } = row as { readonly begin?: Partial<ToolClaim>; readonly by?: { readonly pid?: unknown; readonly startedAt?: unknown }; readonly end?: unknown; readonly read?: unknown };
    if (typeof end === "string") open.delete(end);
    if (typeof read === "string") seen.add(read);
    if (typeof by?.pid === "number" && typeof by.startedAt === "string") owner = { pid: by.pid, startedAt: by.startedAt };
    if (typeof begin?.id !== "string" || typeof begin.tool !== "string" || typeof begin.what !== "string" || typeof begin.digest !== "string") continue;
    if (!(Date.now() - Date.parse(String(begin.at)) <= CLAIM_KEPT_MS)) continue;
    open.set(begin.id, begin as ToolClaim);
  }
  return { ...(owner !== undefined ? { owner } : {}), open: [...open.values()], read: seen };
}

/** The same call gives the same digest, in whatever order its arguments stand. The id that core adds is not one of them. */
function callDigest(tool: string, args: unknown): string {
  const { callId: _id, ...given } = typeof args === "object" && args !== null ? args as Record<string, unknown> : { value: args };
  return createHash("sha256").update(`${tool}\n${canonicalJson(given)}`).digest("hex");
}

/** What a call does, for a line about it: its command, its file, or its arguments; masked like every text that is shown. */
export function describeCall(call: ToolCall): string {
  const args = call.arguments as Record<string, unknown>;
  const [named] = ["command", "path", "file_path", "url"].flatMap((name) => { const value = ownField(args, name); return typeof value === "string" && value.trim() !== "" ? [value] : []; });
  const { callId: _id, ...given } = args;
  return redactSensitiveText(named ?? JSON.stringify(given));
}

const cutWhat = (what: string): string => {
  const line = what.replace(/\s+/gu, " ").trim();
  return line.length > LONGEST_WHAT ? `${line.slice(0, LONGEST_WHAT - 1)}…` : line;
};

/** What the person reads about a call that a process left open. */
export function outcomeUnknownLine(claim: ToolClaim, canAsk: boolean): string {
  return `Outcome unknown, not run again: ${claim.tool} (${claim.what}) was running when Omega ended. Look whether it took effect. ${
    canAsk ? "Omega asks you before it runs the same again." : "Nobody can be asked here, so Omega does not run the same again."}`;
}

/** The approval gate of a chat with the claims in front: a call whose outcome is unknown is asked about first, whatever was allowed before. */
export function askBeforeRepeat<Request extends { readonly toolName: string; readonly arguments: unknown }, Rest extends readonly unknown[]>(
  claims: ToolClaims,
  approve: (request: Request, ...rest: Rest) => Promise<ToolApprovalDecision>,
  ask: (question: { readonly command: string; readonly detail: string }) => Promise<boolean>,
): (request: Request, ...rest: Rest) => Promise<ToolApprovalDecision> {
  return async (request, ...rest) => {
    if (claims.didBefore(request.toolName, request.arguments))
      return { approved: false, reason: "This turn did exactly this before the provider went away, and its result is among the completed results. It was not run again. Go on with what is still missing." };
    const claim = claims.unknownFor(request.toolName, request.arguments);
    if (claim === undefined) return await approve(request, ...rest);
    const detail = `Omega ended while this was running, on ${claim.at.slice(0, 16).replace("T", " ")} UTC. It may have taken effect already, wholly or in part. Run it again?`;
    if (!(await ask({ command: `${claim.tool}: ${claim.what}`, detail })))
      return { approved: false, reason: `Outcome unknown, not run again: Omega ended while ${claim.tool} (${claim.what}) was running, and the user has not said to run it a second time. Look whether it took effect.` };
    claims.runAgain(claim);
    return await approve(request, ...rest);
  };
}

/** Sends such a call to that gate also where nothing else asks about it. */
export function repeatNeedsApproval<Tool>(
  claims: ToolClaims,
  required: (tool: Tool, call: ToolCall) => string | undefined,
): (tool: Tool, call: ToolCall) => string | undefined {
  return (tool, call) => claims.didBefore(call.name, call.arguments) || claims.unknownFor(call.name, call.arguments) !== undefined
    ? "it may have run already" : required(tool, call);
}
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, close, fdatasync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import type { ToolApprovalDecision, ToolCall } from "@omega/core";
import { canonicalJson } from "./forged-tools.js";
import { processIsGone } from "./live-sessions.js";
import { redactSensitiveText } from "./local-diagnostics.js";

/** What a run was doing when its provider went away. */
export interface ParkingPlace {
  readonly error: unknown;
  /** Tools of the turn that began, and those that ended. */
  readonly toolsStarted: number;
  readonly toolsSettled: number;
  /** Something of the answer is on the screen or in the output. */
  readonly hasText: boolean;
  readonly claims: Pick<ToolClaims, "open" | "isKept">;
}

/**
 * Whether a run may be parked and go on by itself where it stands. It may once every tool that began has ended: a call whose
 * outcome nobody knows is not passed over and not run again without a person. Nor may it when its calls cannot be written
 * down, or when nothing has come yet and the one request may have been sent: that one would be paid twice.
 */
export function mayParkAt(place: ParkingPlace): boolean {
  if (!isProviderOutage(place.error) || !place.claims.isKept() || place.claims.open().length > 0) return false;
  if (place.toolsStarted !== place.toolsSettled) return false;
  return place.toolsStarted > 0 || place.hasText || !mayHaveBeenDispatched(place.error);
}

const LONGEST_SHOWN = 4_000;
const alreadyRead = (text: string): string =>
  `The user has already read this much of your reply. Go on behind it, and do not repeat it:\n${text.length > LONGEST_SHOWN ? `… ${text.slice(-LONGEST_SHOWN)}` : text}`;

/** How far a turn has come: what its run goes on from when the provider was away in the middle of it. */
export class TurnPlace {
  private started = 0;
  private settled = 0;
  /** So many of them stand in the transcript with their results. */
  private written = 0;
  private steps = 0;
  private stepsSeen = 0;
  private transcript: readonly Message[] | undefined;
  /** Text came, also when it was taken back since. */
  private hasText = false;
  /** What came of the reply that is being written, behind the last finished step. */
  private cut = "";
  /** What a person has read of replies that were cut off since that step. It stands, however often the provider is asked again. */
  private read = "";

  toolBegan(): void { this.started += 1; }
  toolEnded(): void { this.settled += 1; }

  /** A step is finished: its calls have their results, and `messages` is the whole transcript with them. */
  stepDone(messages: readonly Message[]): void {
    this.steps += 1;
    this.written = this.settled;
    this.transcript = messages; // a reply that was cut off is quoted in it
    this.cut = this.read = "";
  }

  heard(text: string): void {
    if (text === "") return;
    this.hasText = true;
    this.cut += text;
  }

  /** The runtime takes back the reply that is being written, not one that was cut off before. */
  takenBack(): void { this.cut = ""; }

  /** Whether anything came or ran. Until then the usual retries ask again, and nothing has to go on. */
  isTraced(): boolean { return this.hasText || this.started > 0; }

  /** {@link mayParkAt}, and what has run stands in the transcript: a run that began at the front again would do it twice. */
  mayPark(error: unknown, claims: ParkingPlace["claims"]): boolean {
    return this.written === this.settled && mayParkAt({ error, toolsStarted: this.started, toolsSettled: this.settled, hasText: this.hasText, claims });
  }

  /** Whether a step was finished since this was asked last. */
  hasMoved(): boolean {
    const moved = this.steps > this.stepsSeen;
    this.stepsSeen = this.steps;
    return moved;
  }

  /**
   * A new run begins where the last one stood. This is what it is given: the transcript up to the last finished step.
   * `isRead` says that a person has read the text that was cut off; else the model writes the whole answer. Before the first
   * finished step it is the message itself.
   */
  goOn(input: RunInput, isRead: boolean): RunInput {
    if (isRead) this.read += this.cut;
    this.cut = "";
    const read = this.read.trim() !== "" ? alreadyRead(this.read.trim()) : undefined;
    if (this.transcript === undefined) return read === undefined ? input : { ...input, input: withText(input.input, `(The model provider was away, so your reply was cut off. ${read})`) };
    return {
      ...input,
      input: [
        "The model provider was away for a while, so this turn was cut off. It goes on now, by itself.",
        "Every step above is finished, with its result. Do not run a finished command, edit, submission or other side effect again. Go on with what is still missing, with your tools, and then give your answer.",
        ...(read === undefined ? [] : [read]),
      ].join("\n"),
      history: this.transcript.filter(({ role }) => role !== "system"),
    };
  }

  /** The answer of the run that went on, behind the part of it that a person has read already: the same text as on the screen. */
  whole(output: RunOutput): RunOutput {
    return this.read.trim() === "" || typeof output.content !== "string" ? output : { ...output, content: this.read + output.content };
  }
}

const withText = (input: RunInput["input"], text: string): RunInput["input"] =>
  typeof input === "string" ? `${input}\n\n${text}` : [...input, { type: "text", text }];

/** Waits for `ms`, or until the person stops the turn. */
export async function sleepOrStop(sleep: (ms: number) => Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let stop = (): void => undefined;
  const stopped = new Promise<void>((done) => { stop = done; signal.addEventListener("abort", stop, { once: true }); });
  await Promise.race([sleep(ms), stopped]);
  signal.removeEventListener("abort", stop);
}
import type { Message, RunInput, RunOutput } from "@omega/core";
import { isProviderOutage, mayHaveBeenDispatched } from "./retry-policy.js";
