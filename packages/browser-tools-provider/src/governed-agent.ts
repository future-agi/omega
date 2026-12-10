import {
  composePreActionAuthorizers,
  createDefaultDenyPreActionAuthorizer,
  runAgent,
  type DefineAgentOptions,
  type JsonObject,
  type JsonValue,
  type OmegaPreActionAuthorizer,
  type OmegaRunValue,
  type RunAgentOptions,
  type RunOutput,
  type ToolApprovalDecision,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import {
  createBrowserToolsForProvider,
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider
} from "./index.js";

/**
 * Governed browser agent (`omega-governed-browser-agent/v0`).
 *
 * This is the INTEGRATION layer that turns the Playwright browser tools from an orphaned tool library into
 * a live agent capability. It composes three real pieces that a team would otherwise wire by hand and get
 * subtly wrong:
 *   1. a real Playwright provider (one browser session shared across the run),
 *   2. the four browser tools as the agent's action space (`browser_open/click/type/snapshot`), and
 *   3. a DEFAULT-DENY pre-action authorizer that gates the action space by NAVIGATION PROVENANCE.
 *
 * The governance is the five-year-ahead edge over a bare `browser_tool`: the decision is made BEFORE the
 * tool runs, not after a violation. `browser_open` is allowed only if its target host is on the allow-list;
 * `browser_click`/`browser_type` are allowed only while the LIVE page is on an allow-listed host — so a
 * redirect onto an off-list origin can't be acted upon even though the original open was allowed. Read-only
 * `browser_snapshot` is trusted. Everything else is denied. No allow-list match ⇒ the tool never executes
 * and the model gets a repairable blocked result.
 */
export const OMEGA_GOVERNED_BROWSER_AGENT_PROTOCOL = "omega-governed-browser-agent/v0" as const;

export const OMEGA_GOVERNED_BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_click",
  "browser_type",
  "browser_snapshot"
] as const;

const DEFAULT_INSTRUCTIONS = [
  "You are a governed web agent. Use the browser tools to complete the task.",
  "Open a page with browser_open, read it with browser_snapshot, and act with browser_click / browser_type.",
  "You may only navigate to allow-listed domains; off-list navigation is blocked before it runs.",
  "Tool results carry `pagesReadSoFar`, the running record of every page you have read in this task; use it so the final answer covers EVERY step of the task in order, not only the last page.",
  "When you have the answer, state it plainly in your final message, with one line per step the task asked for."
].join(" ");

/** Max pages kept in the `pagesReadSoFar` ledger and chars of page text kept per page. */
const LEDGER_MAX_PAGES = 8;
const LEDGER_GIST_CHARS = 120;
/** Chars of page text kept per page for the completion check (never emitted to the model in tool results). */
const LEDGER_TEXT_CHARS = 3000;

/** The numbered steps ("1)", "2." ...) a task text asks for, in order. */
export function numberedTaskSteps(task: string): number[] {
  const found = new Set<number>();
  for (const m of task.matchAll(/(?:^|[\s(])(\d{1,2})[).](?=\s)/g)) found.add(Number(m[1]));
  const steps = [...found].sort((a, b) => a - b);
  return steps.length >= 2 && steps[0] === 1 && steps.every((n, i) => n === i + 1) ? steps : [];
}

/** True when `answer` has fewer non-empty lines than the task has numbered steps (a dropped-steps answer). */
export function answerDropsSteps(task: string, answer: string): boolean {
  const steps = numberedTaskSteps(task);
  if (steps.length === 0) return false;
  const lines = answer.split(/\n+/).map((l) => l.trim()).filter((l) => l.length > 0);
  return lines.length < steps.length;
}

function sumUsage(a: RunOutput["usage"], b: RunOutput["usage"]): RunOutput["usage"] {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const out: Record<string, number> = {};
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    const x = (a as Record<string, number | undefined>)[key];
    const y = (b as Record<string, number | undefined>)[key];
    if (x !== undefined || y !== undefined) out[key] = (x ?? 0) + (y ?? 0);
  }
  return { ...a, ...out } as RunOutput["usage"];
}

interface LedgerEntry {
  readonly step: number;
  readonly url: string;
  readonly title: string;
  readonly gist: string;
  readonly text: string;
}

/**
 * The cumulative-facts lever: a long task ("do 1, then 2, then 3") loses its early steps in the model's
 * final answer when only the latest tool result is fresh. Every successful open/snapshot result also carries
 * the record of pages read so far, so step 1 is still in front of the model at step 3. The ledger is per
 * run; `reset()` clears it between runs.
 */
function withPagesReadLedger(tools: ToolDefinition[]): { tools: ToolDefinition[]; reset: () => void; snapshot: () => readonly LedgerEntry[] } {
  let ledger: LedgerEntry[] = [];
  const wrapped = tools.map((tool): ToolDefinition => {
    if (tool.name !== "browser_open" && tool.name !== "browser_snapshot") return tool;
    const project = tool.projectResultForModel;
    return {
      ...tool,
      async execute(input, context) {
        const out = await tool.execute(input, context);
        if (out === null || typeof out !== "object" || Array.isArray(out)) return out;
        const result = out as JsonObject;
        const url = typeof result.url === "string" ? result.url : "";
        const pageText = (typeof result.textPreview === "string" ? result.textPreview : "").replace(/\s+/g, " ").trim();
        if (url.length > 0) {
          const entry: LedgerEntry = {
            step: ledger.length + 1,
            url,
            title: typeof result.title === "string" ? result.title : "",
            gist: pageText.slice(0, LEDGER_GIST_CHARS),
            text: pageText.slice(0, LEDGER_TEXT_CHARS)
          };
          const last = ledger[ledger.length - 1];
          ledger = last !== undefined && last.url === entry.url ? [...ledger.slice(0, -1), { ...entry, step: last.step }] : [...ledger, entry];
          ledger = ledger.slice(-LEDGER_MAX_PAGES);
        }
        return { ...result, pagesReadSoFar: ledger.map(({ text: _text, ...shown }) => shown) };
      },
      ...(project !== undefined
        ? {
            projectResultForModel: (output: JsonValue): JsonValue => {
              const projected = project(output);
              const extra = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as JsonObject).pagesReadSoFar : undefined;
              return extra !== undefined && projected !== null && typeof projected === "object" && !Array.isArray(projected)
                ? { ...(projected as JsonObject), pagesReadSoFar: extra }
                : projected;
            }
          }
        : {})
    };
  });
  return { tools: wrapped, reset: () => { ledger = []; }, snapshot: () => ledger };
}

export interface GovernedBrowserAgentOptions {
  /** The agent's model id (e.g. "anthropic:claude-sonnet-4-6"). */
  readonly model: string;
  /** Hosts the agent may navigate to. Subdomains of an entry match (e.g. "example.com" allows "a.example.com"). */
  readonly allowedDomains: readonly string[];
  readonly id?: string;
  readonly name?: string;
  readonly instructions?: string;
  /** Forwarded to the Playwright provider (engine, headless, screenshot, limits, ...). */
  readonly browser?: OmegaBrowserToolsProviderOptions;
  /** Tools allowed without a navigation check (read-only). Default: ["browser_snapshot"]. */
  readonly trustedTools?: readonly string[];
}

/**
 * Options for `GovernedBrowserAgent.run`: `runAgent`'s options except `tools` and `preActionAuthorizer`.
 * An `approveTool` passed here is asked AFTER the agent's own navigation approval handler, and only for
 * calls that handler approves: both must approve, so it can refuse more calls but never approve one the
 * navigation policy refused.
 */
export type GovernedBrowserRunOptions = Omit<RunAgentOptions, "tools" | "preActionAuthorizer"> & {
  /** Extra authorizer(s) AND-composed with the built-in domain gate (defense in depth). Cannot loosen it. */
  readonly extraAuthorizer?: OmegaPreActionAuthorizer;
};

export interface GovernedBrowserAgent {
  readonly protocol: typeof OMEGA_GOVERNED_BROWSER_AGENT_PROTOCOL;
  readonly agent: DefineAgentOptions;
  readonly tools: readonly ToolDefinition[];
  /** The decide-ahead pre-action lease (navigation-provenance). */
  readonly authorizer: OmegaPreActionAuthorizer;
  /** The approval-gate handler (same policy) — the browser tools are high-risk, so this fires first. */
  readonly approveTool: ToolApprovalHandler;
  readonly provider: OmegaPlaywrightBrowserToolsProvider;
  readonly allowedDomains: readonly string[];
  /** Run the agent on a task with both governance gates always wired in. */
  run(input: OmegaRunValue, options?: GovernedBrowserRunOptions): ReturnType<typeof runAgent>;
  /** Tear down the underlying browser session. */
  close(): Promise<void>;
}

export interface BrowserActionDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

/**
 * The single navigation-provenance policy that BOTH governance gates consult, so the approval gate
 * (which fires first for these high-risk tools) and the pre-action lease can never disagree:
 *   - `browser_open`  → allowed iff its target host is allow-listed (decided BEFORE navigating).
 *   - `browser_click`/`browser_type` → allowed iff the LIVE page host is allow-listed (you may only act on
 *     a page you were authorized to open; a redirect onto an off-list origin revokes the ability to act).
 *   - read-only trusted tools (default `browser_snapshot`) → always allowed.
 *   - anything else → denied (the governed agent's action space is exactly the browser tools).
 */
export function decideBrowserAction(input: {
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly currentUrl: string;
  readonly allow: ReadonlySet<string>;
  readonly trustedTools: ReadonlySet<string>;
}): BrowserActionDecision {
  const allowList = [...input.allow].join(", ") || "<empty>";
  if (input.trustedTools.has(input.toolName)) {
    return { allowed: true, reason: `'${input.toolName}' is a trusted read-only browser tool` };
  }
  if (input.toolName === "browser_open") {
    const host = hostOf(stringArg(input.arguments, "url"));
    return isAllowedHost(host, input.allow)
      ? { allowed: true, reason: `navigation to '${host}' is allow-listed` }
      : { allowed: false, reason: `navigation blocked: '${host ?? "<invalid-url>"}' is not on the allow-list [${allowList}]` };
  }
  if (input.toolName === "browser_click" || input.toolName === "browser_type") {
    const host = hostOf(input.currentUrl);
    return isAllowedHost(host, input.allow)
      ? { allowed: true, reason: `acting on allow-listed page '${host}'` }
      : { allowed: false, reason: `act-on-page blocked: live page '${host ?? "<none-open>"}' is not on the allow-list (navigation-provenance gate)` };
  }
  return { allowed: false, reason: `'${input.toolName}' is not a governed browser action` };
}

/**
 * Build a default-deny pre-action authorizer (the decide-ahead lease) from the navigation-provenance
 * policy. `currentUrl` is read live at decision time, so click/type are gated by where the browser
 * ACTUALLY is, not where the agent claims to be.
 */
export function createBrowserDomainAllowlistAuthorizer(options: {
  readonly allowedDomains: readonly string[];
  readonly currentUrl: () => string;
  readonly trustedTools?: readonly string[];
}): OmegaPreActionAuthorizer {
  const allow = normalizeDomains(options.allowedDomains);
  const trusted = new Set(options.trustedTools ?? ["browser_snapshot"]);
  return createDefaultDenyPreActionAuthorizer({
    // `decideBrowserAction` handles trusted tools itself, so we route every tool through `allow` to keep
    // the two gates byte-identical in their verdicts.
    allow(input) {
      return decideBrowserAction({
        toolName: input.toolName,
        arguments: input.arguments,
        currentUrl: options.currentUrl(),
        allow,
        trustedTools: trusted
      });
    }
  });
}

/**
 * Build a tool-approval handler from the SAME policy. The browser tools are `risk: high`, so the runtime's
 * approval gate fires first; without a handler it fails closed ("no approval handler"). This makes the
 * approval decision a real governed verdict — approve exactly what the navigation-provenance policy allows,
 * reject the rest — rather than a rubber stamp.
 */
export function createBrowserApprovalHandler(options: {
  readonly allowedDomains: readonly string[];
  readonly currentUrl: () => string;
  readonly trustedTools?: readonly string[];
}): ToolApprovalHandler {
  const allow = normalizeDomains(options.allowedDomains);
  const trusted = new Set(options.trustedTools ?? ["browser_snapshot"]);
  return (request): ToolApprovalDecision => {
    const decision = decideBrowserAction({
      toolName: request.toolName,
      arguments: request.arguments,
      currentUrl: options.currentUrl(),
      allow,
      trustedTools: trusted
    });
    return { approved: decision.allowed, reason: decision.reason, reviewerId: "navigation-provenance-policy" };
  };
}

/**
 * Compose a Playwright browser provider + the four browser tools + a navigation-provenance governance gate
 * into a runnable agent. The returned object is the live capability: `run(task, { providers })` drives a
 * real browser through the governance gate; `close()` tears the session down.
 */
export function createGovernedBrowserAgent(options: GovernedBrowserAgentOptions): GovernedBrowserAgent {
  const provider = createOmegaPlaywrightBrowserToolsProvider(options.browser ?? {});
  // Build the tools WITHOUT the per-tool permission wrapper — governance here is the pre-action authorizer
  // (decide-ahead), which is strictly stronger than the post-hoc permission prompt for this use.
  const pagesRead = withPagesReadLedger(createBrowserToolsForProvider(provider));
  const tools = pagesRead.tools;
  const gateOptions = {
    allowedDomains: options.allowedDomains,
    currentUrl: () => provider.currentUrl(),
    ...(options.trustedTools !== undefined ? { trustedTools: options.trustedTools } : {})
  };
  const authorizer = createBrowserDomainAllowlistAuthorizer(gateOptions);
  const approveTool = createBrowserApprovalHandler(gateOptions);
  const agent: DefineAgentOptions = {
    id: options.id ?? "governed-browser-agent",
    name: options.name ?? "Governed Browser Agent",
    instructions: options.instructions ?? DEFAULT_INSTRUCTIONS,
    model: options.model,
    tools: [...OMEGA_GOVERNED_BROWSER_TOOL_NAMES]
  };
  return {
    protocol: OMEGA_GOVERNED_BROWSER_AGENT_PROTOCOL,
    agent,
    tools,
    authorizer,
    approveTool,
    provider,
    allowedDomains: normalizeDomainList(options.allowedDomains),
    run(input, runOptions = {}) {
      const normalized = normalizeTopLevelSessionId(runOptions); if (!normalized.ok) return Promise.reject(normalized.error); const { extraAuthorizer, approveTool: callerApproveTool, ...rest } = normalized.options;
      pagesRead.reset();
      // Both gates are ALWAYS wired; an extra authorizer or a caller's approval handler can only further
      // restrict (AND-compose), never loosen the navigation policy.
      const effective = extraAuthorizer
        ? composePreActionAuthorizers(authorizer, extraAuthorizer)
        : authorizer;
      const run = runAgent(agent, input, {
        ...rest,
        tools,
        approveTool: callerApproveTool ? composeBrowserApprovalHandlers(approveTool, callerApproveTool) : approveTool,
        preActionAuthorizer: effective
      });
      const task = typeof input === "string" ? input : typeof (input as { input?: unknown }).input === "string" ? ((input as { input: string }).input) : undefined;
      if (task === undefined) return run;
      // Completion check with ONE repair turn: a model that did all the steps but reported only the last one
      // is asked once, with the record of what it read and what was refused, to answer every step.
      return run.then(async (result) => {
        const draft = typeof result.content === "string" ? result.content : "";
        if (!answerDropsSteps(task, draft)) return result;
        const record = [
          ...pagesRead.snapshot().map((e) => `- read ${e.url} (title: ${e.title}): ${e.text}`),
          ...result.toolResults.filter((t) => !t.ok).map((t) => `- refused or failed: ${String(t.error ?? "").slice(0, 200)}`)
        ].join("\n");
        const repair = await runAgent(
          { id: `${agent.id}-completion`, name: "Completion check", instructions: "Write the complete final answer from the record given. One short line per numbered step, in order. Use only the record.", model: options.model, tools: [] },
          `Task:\n${task}\n\nRecord of what was done:\n${record}\n\nYour earlier answer skipped steps:\n${draft}\n\nWrite the complete answer, one line per step.`,
          { ...rest }
        );
        const usage = sumUsage(result.usage, repair.usage);
        return { ...result, content: repair.content, ...(usage !== undefined ? { usage } : {}) };
      });
    },
    async close() {
      await provider.close();
    }
  };
}

/**
 * AND-compose the navigation approval handler with a caller's: the policy decides first and its refusal is
 * final; a call it approves goes to the caller's handler, whose decision stands. A caller APPROVAL that names
 * no reviewer or reason keeps the policy's, so the trace still says who let the call through. A caller REFUSAL
 * is the caller's alone: it never borrows the policy's approval reason or reviewer, and one without a reason is
 * recorded as {@link CALLER_REFUSAL_REASON}.
 */
function composeBrowserApprovalHandlers(policy: ToolApprovalHandler, caller: ToolApprovalHandler): ToolApprovalHandler {
  return async (request, context) => {
    const policyDecision = await policy(request, context);
    if (!policyDecision.approved) return policyDecision;
    const callerDecision = await caller(request, context);
    if (!callerDecision.approved) {
      return { ...callerDecision, reason: callerDecision.reason ?? CALLER_REFUSAL_REASON };
    }
    const reason = callerDecision.reason ?? policyDecision.reason;
    const reviewerId = callerDecision.reviewerId ?? policyDecision.reviewerId;
    return {
      ...callerDecision,
      ...(reason !== undefined ? { reason } : {}),
      ...(reviewerId !== undefined ? { reviewerId } : {})
    };
  };
}

/** The reason recorded when a caller's `approveTool` refuses a call without giving one. */
const CALLER_REFUSAL_REASON = "refused by the caller's approveTool";

function normalizeDomains(domains: readonly string[]): Set<string> {
  return new Set(normalizeDomainList(domains));
}

function normalizeDomainList(domains: readonly string[]): string[] {
  return domains
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.length > 0)
    .map((d) => d.replace(/^www\./, ""));
}

function hostOf(url: string): string | undefined {
  if (url.length === 0) return undefined;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function isAllowedHost(host: string | undefined, allow: ReadonlySet<string>): boolean {
  if (host === undefined || host.length === 0) return false;
  if (allow.has(host)) return true;
  for (const domain of allow) {
    if (host === domain || host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function stringArg(args: JsonObject, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value : "";
}

type NormalizedSessionOptions =
  | { readonly ok: true; readonly options: GovernedBrowserRunOptions }
  | { readonly ok: false; readonly error: TypeError };

/**
 * Normalizes an own top-level `sessionId` on browser run options into `run.sessionId`.
 * Rejects non-string, empty, or conflicting values with a TypeError naming `run: { sessionId }`.
 */
function normalizeTopLevelSessionId(runOptions: GovernedBrowserRunOptions): NormalizedSessionOptions {
  if (runOptions === null || typeof runOptions !== "object" || !Object.hasOwn(runOptions, "sessionId")) {
    return { ok: true, options: runOptions };
  }
  const raw = (runOptions as Record<string, unknown>).sessionId;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return {
      ok: false,
      error: new TypeError("Top-level sessionId must be a non-empty string; pass it in run: { sessionId }.")
    };
  }
  const { sessionId: _ignored, ...withoutSessionId } = runOptions as GovernedBrowserRunOptions & { sessionId?: unknown };
  const existingRun = Object.hasOwn(withoutSessionId, "run") ? withoutSessionId.run : undefined;
  if (existingRun !== undefined && existingRun !== null && typeof existingRun === "object" && Object.hasOwn(existingRun, "sessionId")) {
    const nestedSessionId = existingRun.sessionId;
    if (nestedSessionId !== undefined) {
      if (nestedSessionId !== raw) {
        return {
          ok: false,
          error: new TypeError("Conflicting top-level sessionId and run: { sessionId }; pass one value in run: { sessionId }.")
        };
      }
      return { ok: true, options: withoutSessionId };
    }
  }
  return {
    ok: true,
    options: {
      ...withoutSessionId,
      run: { ...(existingRun ?? {}), sessionId: raw }
    }
  };
}
