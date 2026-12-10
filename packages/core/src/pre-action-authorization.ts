import type { JsonObject, Message, RuntimeContext, ToolCall, ToolDefinition, ToolResult } from "./types.js";

/**
 * Pre-action authorization (`omega-pre-action-authorization/v0`) — one of the framework's NEW governed
 * primitives. The 2026 agentic-security gap is that frameworks catch a sandbox/tool violation AFTER an
 * untrusted call runs; this records a DEFAULT-DENY lease decision BEFORE the tool/exec runs, so an
 * unauthorized action never executes in the first place (the OWASP-agentic "least-authority, decide
 * ahead" boundary). It composes role authorization + an explicit allow lease + the sandbox port.
 *
 * Default-OFF: a runtime with no authorizer never consults this ⇒ byte-identical. When an authorizer is
 * set, the tool-loop asks it BEFORE `tools.execute`; a deny returns a blocked tool result (the tool is
 * never invoked) and is traced; an allow records the lease id and proceeds.
 */

export const OMEGA_PRE_ACTION_AUTHORIZATION_PROTOCOL = "omega-pre-action-authorization/v0" as const;

/** What the runtime passes to `OmegaPreActionAuthorizer.authorize` for one tool call. */
export interface OmegaPreActionAuthorizationInput {
  /** The name of the tool the model called. */
  readonly toolName: string;
  /** The id of the tool call. The default lease id is built from it. */
  readonly toolCallId: string;
  /** The arguments the model passed to the tool. */
  readonly arguments: JsonObject;
  /** The run's context: its ids, agent, user, workspace and metadata. */
  readonly context: RuntimeContext;
  /** The tool definition, when registered — for risk/annotation-aware decisions. */
  readonly tool?: ToolDefinition;
  /** Optional system prompt active for the run, when provided by the runtime. */
  readonly systemPrompt?: string;
  /** Optional read-only view of the conversation messages observed so far. */
  readonly messages?: readonly Message[];
  /** Optional read-only view of prior tool results observed so far in this run. */
  readonly toolResults?: readonly ToolResult[];
  /** Whether the run started with prior conversation history (`RunInput.history`). */
  readonly hasPriorHistory?: boolean;
}

/** An authorizer's answer for one tool call. */
export interface OmegaPreActionDecision {
  /** `true` lets the call run; `false` blocks it before it runs, and the model gets a blocked tool result. */
  readonly allowed: boolean;
  /** Why allowed/denied (the audit reason); shown in the blocked tool result + trace. */
  readonly reason?: string;
  /** A lease id stamped on an allow, so the decision is referenceable in the audit ledger. */
  readonly leaseId?: string;
}

/** A port consulted before a tool executes. Must not throw — return a deny on uncertainty (fail-closed). */
export interface OmegaPreActionAuthorizer {
  authorize(input: OmegaPreActionAuthorizationInput): OmegaPreActionDecision | Promise<OmegaPreActionDecision>;
}

export interface DefaultDenyPreActionAuthorizerOptions {
  /**
   * Names of tools that are always allowed, such as read-only, low-risk tools. Every other tool is
   * denied unless `allow` grants it.
   */
  readonly trustedTools?: readonly string[];
  /**
   * Decides a call to a tool not in `trustedTools`: return `true` or an allowing decision to let it
   * run; anything else denies it. When absent, every tool not in `trustedTools` is denied.
   *
   * Put your role checks and leased grants here. A returned decision is used as it is, with a lease id
   * added to an allow that has none.
   */
  readonly allow?: (input: OmegaPreActionAuthorizationInput) => boolean | OmegaPreActionDecision;
  /**
   * Builds the lease id stamped on each allow. When absent, the id is
   * `lease:<toolName>:<toolCallId>`.
   */
  readonly leaseIdFor?: (input: OmegaPreActionAuthorizationInput) => string;
}

/**
 * A default-deny authorizer: a tool runs only if it is `trustedTools` or `allow` grants it; otherwise it
 * is blocked BEFORE execution. The principle (decide ahead, least authority) — callers compose role +
 * lease checks inside `allow`.
 */
export function createDefaultDenyPreActionAuthorizer(
  options: DefaultDenyPreActionAuthorizerOptions = {}
): OmegaPreActionAuthorizer {
  const trusted = new Set(ownField(options, "trustedTools") ?? []); // the caller's own list only: absent, no tool is trusted (PPOLL-RUNTIME-OPTS-b)
  const leaseId = (input: OmegaPreActionAuthorizationInput): string =>
    options.leaseIdFor?.(input) ?? `lease:${input.toolName}:${input.toolCallId}`;
  return {
    authorize(input) {
      if (trusted.has(input.toolName)) {
        return { allowed: true, reason: "trusted tool", leaseId: leaseId(input) };
      }
      const granted = ownField(options, "allow")?.call(options, input); // the caller's own allow only: absent, the call is denied
      if (granted === true) {
        return { allowed: true, reason: "granted by allow lease", leaseId: leaseId(input) };
      }
      if (granted && typeof granted === "object") {
        // Honor a caller-supplied decision, stamping a lease id on an allow if absent.
        return ownField(granted, "allowed") && ownField(granted, "leaseId") === undefined // the decision's own fields
          ? { ...granted, leaseId: leaseId(input) }
          : granted;
      }
      return { allowed: false, reason: `default-deny: '${input.toolName}' is not trusted and no allow lease granted it` };
    }
  };
}

/**
 * AND-composition of pre-action authorizers: a tool is allowed only if EVERY composed authorizer
 * allows it. The FIRST deny short-circuits and its decision is returned — subsequent authorizers
 * are not consulted (fail-closed).
 *
 * **An allow keeps what the allows said**: the composed decision is `{ allowed: true, reason, leaseId }`
 * where `reason` is every allowing authorizer's reason, in order, joined with `"; "`, and `leaseId` is
 * the FIRST lease id any of them returned. A field none of them returned is omitted, so composing
 * allows that carry nothing still yields a bare `{ allowed: true }`. The runtime records both on the
 * `tool.preaction.authorized` trace event.
 *
 * **Empty-list semantics**: an empty authorizer list returns an allow-all no-op. This keeps
 * `composePreActionAuthorizers()` byte-identical with the no-authorizer path (a runtime with no
 * `preActionAuthorizer` set allows everything). Callers who want deny-all with no authorizers
 * should use `createDefaultDenyPreActionAuthorizer()` directly.
 *
 * Async authorizers are awaited in order; evaluation stops at the first deny. Deterministic —
 * no randomness.
 *
 * @example
 * ```ts
 * const authorizer = composePreActionAuthorizers(
 *   createDefaultDenyPreActionAuthorizer({ trustedTools: ["read_file"] }),
 *   createSkillSetAuthorizer(installedArtifacts)
 * );
 * runtime.preActionAuthorizer = authorizer;
 * ```
 */
export function composePreActionAuthorizers(
  ...authorizers: OmegaPreActionAuthorizer[]
): OmegaPreActionAuthorizer {
  // Empty list: no-op allow (byte-identical with the no-authorizer path).
  if (authorizers.length === 0) {
    return { authorize: () => ({ allowed: true, reason: "no authorizers configured (allow-all no-op)" }) };
  }
  return {
    async authorize(input: OmegaPreActionAuthorizationInput): Promise<OmegaPreActionDecision> {
      const reasons: string[] = [];
      let leaseId: string | undefined;
      for (const authorizer of authorizers) {
        const decision = await authorizer.authorize(input);
        if (decisionField(decision, "allowed") !== true) { // the decision's own `allowed` only (PPOLL-RUNTIME-OPTS-b)
          // Short-circuit: first deny wins; later authorizers are never consulted. Only `allowed === true`
          // allows, so a missing or malformed decision is a denial too.
          return decision !== null && typeof decision === "object" && ownField(decision, "allowed") === false
            ? decision
            : { allowed: false, reason: "pre-action authorizer returned a malformed decision (fail-closed)" };
        }
        const ownReason = ownField(decision, "reason"); if (ownReason !== undefined) {
          reasons.push(ownReason);
        }
        leaseId ??= ownField(decision, "leaseId");
      }
      return {
        allowed: true,
        ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
        ...(leaseId !== undefined ? { leaseId } : {})
      };
    }
  };
}

/**
 * Ask `authorizer` about one call, fail-closed. Only a decision with `allowed === true` allows; a missing or
 * malformed answer is a denial with a reason. An authorizer that never answers is cut by `signal` (the run's
 * abort) so it cannot hang the run. A throw propagates: the tool does not run and the run fails loudly.
 */
export async function authorizeToolCall(
  authorizer: OmegaPreActionAuthorizer,
  input: OmegaPreActionAuthorizationInput,
  signal?: AbortSignal
): Promise<OmegaPreActionDecision> {
  const pending = Promise.resolve(authorizer.authorize(input));
  const answer = signal === undefined ? await pending : await new Promise<OmegaPreActionDecision>((resolve, reject) => {
    const abort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error("Runtime run aborted."));
    if (signal.aborted) { void pending.catch(() => undefined); abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); }
    );
  });
  // The answer's own `allowed`, `reason` and `leaseId`, each read once, settled into a copy with no prototype that the
  // runtime reads from then on: only an own `allowed: true` allows (PPOLL-RUNTIME-OPTS-b).
  return settledDecision(answer);
}
// PPOLL-RUNTIME-OPTS-b: a decision's `allowed`, `reason` and `leaseId`, and the default-deny
// authorizer's `trustedTools` and `allow`, read as their holder holds them, itself or through its own class or base object
// (own-fields.ts `ownField`), never `Object.prototype`'s. Absent, each narrows: a decision with no `allowed` of its own is
// a denial, and an authorizer with no `trustedTools` or `allow` of its own trusts no tool. A field only a Proxy's `get`
// trap answers is absent too. Before, an authorizer that answered `{ reason }` was an allow while
// `Object.prototype.allowed` was `true` (a JSON merge can write it), and `Object.prototype.trustedTools` named the tools a
// default-deny authorizer let run. At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
/** `key` of a decision an authorizer returned, as it holds it; `undefined` for a missing (`null` or `undefined`) answer. */
function decisionField(decision: unknown, key: "allowed" | "reason"): unknown {
  return decision === null || decision === undefined ? undefined : ownField(decision, key);
}
/**
 * The decision `authorizeToolCall` returns for an authorizer's `answer`: a frozen copy with no prototype, so every later
 * read of it (the runtime's gate, its trace event and the blocked tool result) sees only what the answer held. An
 * answer whose own `allowed` (itself or through its own class or base object) is `true` is an allow that keeps its own
 * `reason` and `leaseId`. Anything else, a missing, primitive or malformed answer included, is a denial with the
 * answer's own `reason` when that is a string, else the fail-closed text. Before, the allow was the answer itself and
 * the denial's reason was read by plain access.
 */
function settledDecision(answer: unknown): OmegaPreActionDecision {
  const holder = typeof answer === "object" && answer !== null ? answer : undefined;
  const settled = Object.create(null) as { allowed: boolean; reason?: string; leaseId?: string };
  const reason = holder === undefined ? undefined : decisionField(holder, "reason");
  if (holder !== undefined && decisionField(holder, "allowed") === true) {
    settled.allowed = true;
    if (reason !== undefined) settled.reason = reason as string;
    const leaseId = ownField(holder as OmegaPreActionDecision, "leaseId");
    if (leaseId !== undefined) settled.leaseId = leaseId;
  } else {
    settled.allowed = false;
    settled.reason = typeof reason === "string" ? reason : "pre-action authorizer returned a malformed decision (fail-closed)";
  }
  return Object.freeze(settled);
}
