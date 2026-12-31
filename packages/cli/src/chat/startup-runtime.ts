import type { ModelProvider } from "@omega/core";
import type { ConnectVendor } from "../connect/store.js";
import { UNUSED_CLAUDE_TOKEN_REASON } from "../connect/backend.js";
import { resolveProjectId } from "./agent-runtime.js";
import {
  CHAT_ACTIVE_TURN_RECOVERY_COMMANDS
} from "./active-turn-input.js";
import {
  resolveChatBackend,
  extractUnknownModelLine,
  isGatewayEndpointMissing,
  isUnknownModelResolutionMessage,
  UNKNOWN_MODEL_FIX, writeStderrNotice
} from "./backend-resolution.js";
import {
  augmentArgsWithConfig,
  loadChatConfigWithDiagnostics,
  resolveChatProfileEnvironment,
  type ChatConfig
} from "./config.js";
import { customProviderDefaultModel } from "./custom-providers.js";
import { closestProviderNames, providerNameNotShown, shownProviderName } from "../provider-name-refusal.js";
import type { ChatConfigDiagnostic } from "./config.js";
import {
  chatProviderBackendChoices,
  chatProviderBackendId,
  chatProviderCatalog,
  chatProviderCatalogEntryForBackend,
  chatProviderDefaultModel,
  chatProviderVendor
} from "./provider-catalog.js";
import type {
  ChatSetupRequiredGuidance
} from "./setup-surface.js";
// The guidance itself is loaded where a start has no model. A chat that starts does not read it, and
// bundle-start-graph.mjs holds the file out of every start.
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";
import { requestedChatBackend } from "./requested-backend.js";
import { chatRequestedModel } from "./session-model-label.js";
import { isRichChatMode } from "./terminal-io.js";
import { chatLaunchWorkspaceRoot } from "./workspace-root.js";

// The startup runtime names the session's model and the name typed for it; its consumers read the label helpers here.
export { chatRequestedModel, formatChatModelLabel, requestedModelName, type ChatRequestedModel } from "./session-model-label.js";
import type { ChatProfileSelection, ChatCommandIo } from "./types.js";
import { hasFlag, valueAfter } from "./utils.js";

export const CHAT_STARTUP_LIVE_TERMINAL_UX_PROTOCOL = "omega-chat-startup-live-terminal-ux/v0";
export const CHAT_STARTUP_LOADING_PHASES = [
  "waiting",
  "thinking",
  "tool",
  "composing",
  "retrying",
  "blocked"
] as const;
export const CHAT_STARTUP_TERMINAL_STATES = [
  "queued",
  "running",
  "streaming",
  "retrying",
  "blocked",
  "recovery"
] as const;
export const CHAT_STARTUP_STOP_COMMANDS = ["/stop", "/cancel"] as const;

export interface ChatStartupLiveTerminalUx {
  readonly protocol: typeof CHAT_STARTUP_LIVE_TERMINAL_UX_PROTOCOL;
  readonly source: "startup-runtime";
  readonly status: "ready" | "recovery";
  readonly reason: "startup-resolved" | "startup-auth-failure" | "startup-unknown-model" | "startup-unknown-backend" | "startup-missing-model";
  readonly backend: string;
  readonly model: string;
  readonly terminal: {
    readonly json: boolean;
    readonly rich: boolean;
    readonly usingReadline: boolean;
  };
  readonly loading: {
    readonly phases: typeof CHAT_STARTUP_LOADING_PHASES;
    readonly terminalStates: typeof CHAT_STARTUP_TERMINAL_STATES;
    readonly startupState: "loading-backend" | "backend-ready" | "setup-required";
    readonly firstTurnState: "waiting";
    readonly activeTurnStatusline: "status=<queued|running|streaming|retrying|blocked>";
    readonly clearsBeforeStreamingText: true;
    readonly transitions: readonly ChatStartupLiveTerminalTransition[];
  };
  readonly streaming: {
    readonly firstTextAction: "clear-transient-activity-line";
    readonly statusline: "status=streaming";
    readonly finalRender: "append-missing-suffix-only";
    readonly duplicateStreamedText: false;
  };
  readonly activeTurn: {
    readonly active: false;
    readonly nextTurn: 1;
    readonly queueChip: "hidden-until-active-or-queued";
    readonly queueCounts: {
      readonly queued: 0;
      readonly nextTurnInputs: 0;
      readonly afterTurnCommands: 0;
    };
    readonly promptText: "queue-next-turn";
    readonly modelTurnSlash: "queue-next-turn";
    readonly unknownSlash: "queue-next-turn";
    readonly commandOnlySlash: "drain-after-active-turn";
    readonly immediateInspectSlash: "live-inspect";
    readonly stopCancel: "abort-active-turn-not-queued";
    readonly recoveryCommands: typeof CHAT_ACTIVE_TURN_RECOVERY_COMMANDS;
  };
  readonly recovery: {
    readonly afterFailureStatus: "recovery";
    readonly afterInterruptStatus: "recovery";
    readonly statusline: "status=recovery";
    readonly automaticReplay: false;
    readonly previewCommand: "/retry --json";
    readonly modelTurnCommand: "/retry";
    readonly inspect: readonly ["/activity --json", "/now --json", "/queue --json", "/status --json", "/history --json", "/last"];
    readonly stop: typeof CHAT_STARTUP_STOP_COMMANDS;
    readonly commands: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
  };
  readonly startupRemediation: {
    readonly modelTurns: "allowed-after-startup" | "blocked-until-setup";
    readonly firstRun: readonly ["/instructions --json", "/onboarding --json"];
    readonly setup: readonly ["/setup check --json", "/setup verify --json", "/setup smoke --json"];
    readonly retryStartup: "retry-start";
    readonly message: string;
  };
  readonly visibleIn: readonly ["/activity --json", "/now --json", "/queue --json", "/status --json", "/actions --json"];
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export interface ChatStartupLiveTerminalTransition {
  readonly from: "startup" | "waiting" | "thinking" | "tool" | "composing" | "retrying" | "blocked";
  readonly event: string;
  readonly to: "waiting" | "thinking" | "tool" | "composing" | "retrying" | "blocked" | "recovery" | "ready";
  readonly terminalState: typeof CHAT_STARTUP_TERMINAL_STATES[number] | "ready";
  readonly visible: string;
}

export interface ChatStartupRuntime {
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly config: ChatConfig;
  readonly configDiagnostics: readonly ChatConfigDiagnostic[];
  readonly cfgArgs: readonly string[];
  readonly rich: boolean;
  readonly usingReadline: boolean;
  readonly provider: ModelProvider;
  /**
   * The session's model: the id the backend resolved (`claude-fable-5-1` for `--model fable`), else the `--model`
   * value, else the provider id. Pricing, the route and the saved session read it.
   */
  readonly model: string;
  /** Opt-in per-turn automatic model selection (`--model auto`). */
  readonly autoModel?: boolean;
  /**
   * The `--model` name as typed (trimmed) when it names a different id than {@link model} (`fable`), else absent.
   * A person reads both as `claude-fable-5-1 (from fable)` (`session-model-label.ts`).
   */
  readonly requestedModel?: string; /** With `--json`: the line of `projectModelLine`. */ readonly projectModelLine?: string;
  readonly activeProviderId: string;
  readonly chatVendor: ConnectVendor | undefined; /** Where the messages go, however the chat was started ({@link boundChatRoute}); absent on the offline echo and on an injected provider. */ readonly boundRoute?: string;
  /** Underlying vendor or gateway identifier whose credentials back `provider` (set even when no `--backend` flag was passed). */
  readonly resolvedCredentialVendor?: string; /** The home where its saved key was looked for. */ readonly credentialHome?: string; /** The route that `--model <provider>/<model>` named. */ readonly modelRoute?: ChatModelRoute; readonly loginMethod?: ManagedLoginMethod;
  readonly liveTerminalUx: ChatStartupLiveTerminalUx;
  /**
   * The backend name exactly as requested at launch (`--backend <name>`, trimmed), before catalog
   * resolution canonicalizes aliases (`codex` → `openai`). `undefined` when no backend was named.
   * Benchmark route witnesses attest THIS name: a campaign declares the requested route, while the
   * resolved provider identity travels in the witness's provider fields.
   */
  readonly requestedBackend: string | undefined; /** See `ChatBackendResolution.impliedBackend`. */ readonly impliedBackend?: string; /** Which saved provider answers, when nothing named one (`unnamed-model.ts`). */ readonly storedChoiceLine?: string; /** Who pays, when `--model` takes a chat off its saved provider. */ readonly payerLine?: string;
  /** True only when no backend was configured and the implicit echo fallback answered resolution. */
  readonly keylessFallback: boolean; /** The address of the person's own that waits for the name of its model. */ readonly unlisted?: UnlistedService;
  /** The chat was opened again and goes on with its own provider and model (reopened-session-route.ts), which is no choice for new chats. */
  readonly reopened?: true; /** Why such a chat does not go on where it was. */ readonly notWhereItRan?: string; /** Where such a chat goes on, or why not where it was: said in the place of {@link storedChoiceLine}. */ readonly reopenedLine?: string;
}

export interface ChatStartupFailureContext {
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly config: ChatConfig;
  readonly configDiagnostics: readonly ChatConfigDiagnostic[];
  readonly cfgArgs: readonly string[];
  readonly rich: boolean;
  readonly usingReadline: boolean;
  readonly backend: string;
  readonly model: string;
  readonly liveTerminalUx: ChatStartupLiveTerminalUx;
  /** The setup receipt the failure printed; a one-shot's `--json` keeps only its plain fields (chat-command/startup.ts). */
  readonly guidance?: ChatSetupRequiredGuidance;
}

/**
 * X-7 — A STARTUP FAILURE MUST BE READABLE BEFORE IT IS COMPLETE.
 *
 * The failure message the operator gets is the setup-required guidance receipt plus the live-terminal-UX
 * protocol receipt: ~60 lines of machine-shaped `--json` field dumps. Measured against the built CLI in a
 * PTY (`omega chat --backend vertex --model gemini-3.5-flash`), the ONE line that says what actually went
 * wrong — `detail   unknown custom provider: vertex` — was line 4 of 60, and nothing anywhere in those 60
 * lines listed the backend names that WOULD have worked. That is the owner's "unexplained dead start":
 * the product knew the cause and knew the fix and printed neither where a human reads.
 *
 * This is the two-to-five-line answer, built from the SAME facts (the resolver's own detail string and the
 * provider catalog — no invented diagnosis). It is prepended to the human message so it is read first, and
 * carried structurally on the failure so a surface (the TUI) can render it as its own card instead of
 * re-parsing 60 lines of receipt.
 */
export interface ChatStartupActionableFailure {
  /** One line: what went wrong, in the operator's words. */
  readonly summary: string;
  /** Concrete next steps, each `label` + `text`. Every one is runnable in this product. */
  readonly fixes: readonly { readonly label: string; readonly text: string }[];
  /** Nothing is wrong but that no service is connected: what a chat says that can ask for one itself, above the ways to connect. */
  readonly toConnect?: { readonly what: string; readonly next: string };
}

export type ChatStartupRuntimeResolution =
  | { readonly ok: true; readonly runtime: ChatStartupRuntime }
  | {
      readonly ok: false;
      readonly message: string; /** The chat ran on a model of the person's own computer and is not opened at a provider by itself: what to say, and nothing else is tried. */ readonly staysWhereItRan?: string;
      readonly actionable: ChatStartupActionableFailure;
      readonly context: ChatStartupFailureContext;
    };

/** `resolveChatBackend`'s wording when the `--backend` name is not a catalog vendor or a declared custom one. */
const UNKNOWN_BACKEND_DETAIL = /^unknown custom provider:/i;

/** `formatModelWithoutBackendMessage`'s wording: `--model <id>` with no backend named or configured. */
const MODEL_WITHOUT_BACKEND_DETAIL = /^--model (\S+) names no backend\b/u;

/**
 * The backend list as ONE line, the providers the user added first: as many names as fit, then how many more. The full
 * alias table on screen was the wall this card exists to replace (measured: 3 wrapped lines + an alias line).
 */
function backendChoicesLine(width: number, env: NodeJS.ProcessEnv): string {
  const catalog = new Set(chatProviderCatalog().map((entry) => entry.backend));
  const own = chatBackendNames(env).map((entry) => entry.name).filter((name) => !catalog.has(name));
  const choices = [...own, ...chatProviderBackendChoices().filter((choice) => !own.includes(choice))];
  let line = "";
  let shown = 0;
  for (const choice of choices) {
    const next = line.length === 0 ? choice : `${line}, ${choice}`;
    if (next.length > width && shown > 0) break;
    line = next;
    shown += 1;
  }
  return shown < choices.length ? `${line}, … (${choices.length} in all)` : line;
}

/** The resolver's first sentence: the problem. The rest of its detail is remediation we restate. */
function leadingSentence(detail: string): string {
  const match = /^(.+?[.!?])(?:\s|$)/u.exec(detail);
  return (match?.[1] ?? detail).trim();
}

/**
 * The model id, provider and shorthand out of a catalog-miss detail (`Unknown model "x" for provider "y"`, then
 * ` (the shorthand "z" names it)` when a shorthand named the id), falling back to what was requested when the
 * detail has another shape.
 */
function unknownModelParts(detail: string, fallback: { readonly model: string; readonly backend: string }): {
  readonly model: string;
  readonly provider: string;
  readonly shorthand?: string;
} {
  const match = /Unknown model "([^"]+)" for provider "([^"]+)"(?: \(the shorthand "([^"]+)" names it\))?/u.exec(detail);
  return {
    model: match?.[1] ?? fallback.model,
    provider: match?.[2] ?? fallback.backend,
    ...(match?.[3] !== undefined ? { shorthand: match[3] } : {})
  };
}

/**
 * The short card: what went wrong in one line, then the ONE next action (plus at most the facts that
 * action needs). Kinds are told apart by the resolver's own detail string, never guessed:
 *  - an unknown `--backend` lists the real names on one line (and leads with the closest match);
 *  - an unknown `--model` is a catalog miss, so it never offers sign-in advice to a signed-in user;
 *  - a missing credential names the vendor's own sign-in and key, then the restart.
 */
export function buildChatStartupActionableFailure(input: {
  readonly backend: string;
  readonly model: string;
  readonly detail: string;
  /** Where the providers the user added are looked up; the environment of this process when not given. */
  readonly env?: NodeJS.ProcessEnv;
}, profile?: ChatProfileSelection): ChatStartupActionableFailure {
  const detail = input.detail.trim().split("\n")[0]?.trim() ?? "";
  if (UNKNOWN_BACKEND_DETAIL.test(detail)) {
    const env = input.env ?? process.env, suggestion = closestProviderNames(input.backend, chatBackendNames(env), 1)[0]; const gone = goneProvider(input.backend, env); if (gone !== undefined) return goneProviderFailure(gone, env);
    return {
      summary: chatBackendNameForCard(input.backend, (shown) => `no backend named "${shown}"`, (notShown) => `no backend: ${notShown}`, env),
      fixes: [
        suggestion !== undefined
          ? { label: "next", text: `start again with --backend ${suggestion}   (closest match)` }
          : { label: "next", text: "start again with --backend <name>, one of:" },
        { label: "backends", text: backendChoicesLine(72, env) },
        { label: "custom", text: "omega providers add --openai-compatible <url> --id <name>   (adds your own)" }
      ]
    };
  }
  if (detail === OMEGA_LOCAL_ONLY_REFUSAL) {
    return {
      summary: detail,
      fixes: [
        { label: "next", text: "choose a local backend (--backend ollama or --backend lmstudio), or unset OMEGA_LOCAL_ONLY" }
      ]
    };
  }
  // A models.json provider that is not in use: the detail says why and what to change, and signing in would not help.
  // An own address whose key is in a variable that is empty: neither a sign-in nor another model would help.
  const emptyVariable = / is not configured; set ([A-Za-z_]\w*)\.$/u.exec(detail)?.[1];
  if (emptyVariable !== undefined) return { summary: detail.slice(0, -1), fixes: [{ label: "next", text: `set ${emptyVariable} in this shell, then start omega chat again` }] };
  const nameless = MISSING_MODEL_DETAIL.test(detail) ? /^provider (\S+)/u.exec(detail)?.[1] : undefined; // it was asked and named none
  const [, why, question, command] = /^(provider \S+ is not in use: .+?)\. Only if (.+?): "(omega providers add [^"]+)"\.?$/u.exec(detail) ?? []; if (command !== undefined) return { summary: why!, fixes: [{ label: "next", text: "omega providers list" }, { label: "or", text: `only if ${question}:` }, { label: "", text: withProjectProfile(command, profile) }] }; if (/^provider \S+ is not in use: /u.test(detail)) return { summary: detail, fixes: [...(nameless !== undefined ? [{ label: "next", text: `omega chat --backend ${nameless} --model <name>   (a model that ${nameless} has)` }] : []), ...(/\/trust\b/u.test(detail) ? [{ label: "next", text: withProjectProfile(CONFIRM_PROVIDER_FIX, profile) }] : []), { label: detail.includes("/trust") || nameless !== undefined ? "list" : "next", text: "omega providers list" }] };
  // `--model auto` under a list of allowed providers that leaves none of those set up: the detail has the list and both ways out.
  const noneAllowed = /^(--model auto did not start: .+?)\. Nothing was sent\. To go on, (.+)$/u.exec(detail);
  if (noneAllowed !== null) return { summary: noneAllowed[1]!, fixes: [{ label: "next", text: noneAllowed[2]! }] };
  // The key is there and the vendor's address is not (providers/resolve-selection.ts): the sentence names what to set, and a key or a sign-in would not help.
  if (/^endpoint_not_configured: /u.test(detail)) return { summary: `${input.backend} could not start — ${leadingSentence(detail.replace(/^endpoint_not_configured: /u, ""))}`, fixes: [{ label: "next", text: "set the address in this shell, then start omega chat again" }] };
  // A saved key that a tool call would send to another address (connect/saved-key-address.ts): a new key or a sign-in would not help.
  if (detail.includes("Not sent: ") && detail.endsWith(SEND_IT_YOURSELF)) {
    const reason = detail.slice(detail.indexOf("Not sent: "), -SEND_IT_YOURSELF.length).trim();
    return { summary: `${input.backend} could not start — ${reason}`, fixes: [{ label: "next", text: SEND_IT_YOURSELF }] };
  }
  // The resolved backend is the echo placeholder here, so "echo could not start" would name a backend
  // the operator never asked for; the problem is the missing backend, and the fix is to name one.
  const modelWithoutBackend = MODEL_WITHOUT_BACKEND_DETAIL.exec(detail);
  if (modelWithoutBackend !== null) {
    const model = modelWithoutBackend[1]!, named = backendNamedIn(model), listed = /\. Listed by: (.+)\. Pass --backend (.+) --model \S+\.(?: (.+)\.)?$/u.exec(detail); if (listed !== null) return { summary: `--model ${model} names no backend, and none is selected`, fixes: [{ label: "next", text: `start again with --backend ${listed[2]!} --model ${wordToCopy(model, "MODEL")}` }, { label: "listed by", text: listed[1]! }, ...(listed[3] === undefined ? [] : [{ label: "key", text: listed[3] }])] }; const gone = goneProviderOfModel(model); if (gone !== undefined) return goneProviderFailure(gone, input.env ?? process.env);
    return {
      summary: `--model ${model} names no backend, and none is configured`,
      fixes: named !== undefined ? [{ label: "next", text: `start again with --backend ${named.backend} --model ${wordToCopy(named.model, "MODEL")}` }] : [
        { label: "next", text: `start again with --model <vendor>:${wordToCopy(model, "MODEL")}   (for example --model openai:gpt-6-luna)` },
        { label: "or", text: `--backend <vendor> --model ${wordToCopy(model, "MODEL")}` }
      ],
      toConnect: named !== undefined ? { what: `${makerOf(named.backend)} is not connected yet, and ${named.model} runs there.`, next: "Connect it here, or later with /login." }
        : { what: `Omega does not know which service has the model ${model}.`, next: `Connect one here, or later with /login.\n   Or start with its name in front of the model: --model openai:${wordToCopy(model, "MODEL")}` },
    };
  }
  if (isUnknownModelResolutionMessage(detail)) {
    const { model, provider, shorthand } = unknownModelParts(detail, input);
    return {
      // `--model fable` with a catalog that lacks claude-fable-5-1 names that id and the shorthand typed for it.
      summary: `model "${model}" is not available on ${provider}${shorthand !== undefined ? ` (the shorthand "${shorthand}" names it)` : ""}`,
      fixes: [
        { label: "next", text: `start again without --model (uses ${provider}'s default)` },
        { label: "list", text: "omega models   (the model ids this install knows)" }
      ]
    };
  }
  const fixes: { readonly label: string; readonly text: string }[] = [];
  const entry = chatProviderCatalogEntryForBackend(input.backend);
  if (entry !== undefined && entry.credential === "omega-connect") {
    const isQuarantinedClaudeToken =
      entry.backend === "anthropic" && detail.includes(UNUSED_CLAUDE_TOKEN_REASON);
    if (isQuarantinedClaudeToken) {
      fixes.push({
        label: "Claude sub",
        text: "type /login -> Claude Code, or run `omega login --reuse --default` (`omega chat --backend claude-code`)"
      });
      fixes.push({ label: "API key", text: "run `omega login claude` or set ANTHROPIC_API_KEY=… in this shell" });
      fixes.push({ label: "remove token", text: "omega auth logout --claude-token" });
    } else {
      fixes.push({ label: "sign in", text: `type /login, or run omega connect ${entry.backend}` });
      if (entry.apiKeyEnv !== undefined) {
        fixes.push({ label: "or set", text: `${entry.apiKeyEnv}=… in this shell` });
      }
    }
  } else if (entry !== undefined && entry.credential === "service-account" && entry.apiKeyEnv !== undefined) {
    // The house model authenticates with a Google service-account KEY FILE, so "set VAR=… in this shell"
    // is both imprecise (it wants a path, not a secret) and — measured on a live PTY run of
    // `omega chat --backend vertex` with no credential — SELF-DEFEATING: the TUI renders this card
    // through `safeTuiText`, whose `credential-assignment` rule (chat/local-diagnostics.ts) matches any
    // `<name containing "credential">=<value>` and rewrote the one actionable line on screen to
    // `set: GOOGLE_APPLICATION_CREDENTIALS=[redacted]`. The product hid its own answer from the operator.
    // Phrased without `=`/`:` after the variable name it survives redaction intact — and says more.
    // `startup-runtime.test.ts` pins that round trip so a future rewording cannot silently undo it.
    fixes.push({ label: "point", text: `${entry.apiKeyEnv} at your Google service-account JSON key file (absolute path)` });
    fixes.push({
      label: "create one",
      text: "gcloud iam service-accounts keys create sa.json --iam-account <name>@<project>.iam.gserviceaccount.com"
    });
    fixes.push({ label: "project", text: "GOOGLE_CLOUD_PROJECT — only when the key file carries no project_id" });
  } else if (entry?.credential === "gateway") {
    // The gateway's start fails on a missing endpoint: OMEGA_MODEL_API_KEY alone would not start it.
    fixes.push({ label: "set", text: GATEWAY_ENDPOINT_FIX });
  } else if (entry?.credential === "local-cli") {
    fixes.push(isClaudeCodeNotFoundDetail(detail) ? { label: "install", text: "install Claude Code, run `claude` once to sign in, then retry" } : { label: "sign in", text: "run `omega login --reuse` (or `claude auth login --claudeai`)" });
    fixes.push({ label: "or API key", text: "omega login claude  (metered Anthropic Console key)" });
  } else if (entry !== undefined && entry.apiKeyEnv !== undefined) {
    fixes.push({ label: "set", text: `${entry.apiKeyEnv}=… in this shell` });
  }
  fixes.push({ label: input.model === CHAT_MODEL_PLACEHOLDER ? "next" : "then run", text: `omega chat --backend ${wordToCopy(input.backend, "BACKEND")} --model ${input.model === CHAT_MODEL_PLACEHOLDER ? input.model : wordToCopy(input.model, "MODEL")}` });
  // A resolver code (`no_credential: No openai credential ...`) is for scripts; the human line starts at the words.
  const problem = leadingSentence(detail.replace(/^[a-z][a-z_]*:\s+/u, ""));
  return {
    summary: problem.length > 0
      ? `${input.backend} could not start — ${problem}`
      : `${input.backend} could not start — no usable credential was resolved`,
    fixes,
    ...(entry?.credential === "omega-connect" && /^(?:no_credential: )?No \S+ credential found\./u.test(detail)
      ? { toConnect: { what: `${makerOf(entry.backend)} is not connected yet.`, next: `Connect it here, or later with /login.${entry.apiKeyEnv === undefined ? "" : ` Omega also takes a key from ${entry.apiKeyEnv}.`}` } }
      : {})
  };
}

/** The two-to-five-line human block, indented to match the guidance receipt it precedes. */
export function formatChatStartupActionableFailure(actionable: ChatStartupActionableFailure): string {
  const width = actionable.fixes.reduce((max, fix) => Math.max(max, fix.label.length), 0);
  return [
    `  ✗ ${actionable.summary}`,
    ...actionable.fixes.map((fix) => `      ${fix.label.padEnd(width)}  ${fix.text}`),
    ""
  ].join("\n");
}

export function chatHelpRequested(args: readonly string[]): boolean {
  return hasFlag(args, "--help") || hasFlag(args, "-h") || args[0] === "help";
}

/** The directory a chat session runs in: the injected workspace, `--workspace`, or the current directory. */
export function chatWorkspaceRoot(args: readonly string[], io: Pick<ChatCommandIo, "workspace">): string {
  return chatLaunchWorkspaceRoot(args, io.workspace);
}

export async function resolveChatStartupRuntime(
  args: readonly string[],
  io: ChatCommandIo, options: { readonly keylessScriptRefusal?: boolean; readonly modelTyped?: boolean; readonly asksForModel?: boolean; readonly onNotice?: (line: string) => void } = {} // keylessScriptRefusal: only chat-command's entry, never the TUI; asksForModel: only the TUI; onNotice: an interactive chat
): Promise<ChatStartupRuntimeResolution> {
  const json = hasFlag(args, "--json");
  const workspaceRoot = chatWorkspaceRoot(args, io);
  const profileResolution = launchProfileEnvironment(workspaceRoot, io, options.onNotice);
  // An absent env stays absent (the process's own) unless a project profile changed it.
  const changedEnv = io.env !== undefined || profileResolution.env !== process.env;
  const sessionIo = {
    ...io,
    ...(changedEnv ? { env: profileResolution.env } : {}),
    ...(io.profile === undefined ? { profile: profileResolution.profile } : {})
  };
  const configLoad = loadChatConfigWithDiagnostics(workspaceRoot, profileResolution.env);
  const config = configLoad.config;
  const cfgArgs = augmentArgsWithConfig(startedWithArgs(argsWithNamedProvider(args, config.backend, { env: profileResolution.env })), config); const endpoint = io.provider === undefined ? await addedEndpointChoice(cfgArgs, profileResolution.env) : undefined, piped = !json && sessionIo.oneShot !== true && !(sessionIo.stdinIsTty ?? (sessionIo.stdin === undefined && process.stdin.isTTY === true));
  const storedChoice = io.provider === undefined ? await personChatChoice(cfgArgs, profileResolution.env) ?? (piped ? undefined : endpoint) : undefined; if (storedChoice !== undefined) cfgArgs.push("--backend", storedChoice.vendor); // a saved provider or an added endpoint answers without a flag
  if (piped && storedChoice === undefined && endpoint !== undefined) (io.stderr ?? process.stderr).write(`omega: no backend was named, so the offline echo answers these lines, not ${endpoint.vendor}, the endpoint you added. To use it: omega chat --backend ${endpoint.vendor}\n`);
  const rich = !hasFlag(cfgArgs, "--plain") && isRichChatMode(sessionIo, json);
  const usingReadline = sessionIo.stdin === undefined && Boolean(process.stdin.isTTY);
  const resolve = (): ReturnType<typeof resolveChatBackend> => resolveChatBackend(sessionIo, cfgArgs, { config, chatTurns: true, ...(options.modelTyped === true ? { modelTyped: true } : {}), ...(options.keylessScriptRefusal === true ? { keylessScriptRefusal: true } : {}), ...(options.onNotice !== undefined ? { onNotice: options.onNotice } : {}) });
  let backend = await resolve(), unlisted: UnlistedService | undefined, addedLine: string | undefined;
  if (io.provider === undefined && (!piped || options.asksForModel === true) && (backend.ok ? backend.keylessFallback === true : MISSING_MODEL_DETAIL.test(backend.message) || backend.message === KEYLESS_FALLBACK_SCRIPT_NOTICE)) {
    const { modelForUnlisted } = await import("./unlisted-service.js");
    const found = await modelForUnlisted(backend.ok || !MISSING_MODEL_DETAIL.test(backend.message) ? undefined : valueAfter(cfgArgs, "--backend"), { env: profileResolution.env, cwd: workspaceRoot, fetch: io.fetch, saves: options.asksForModel === true && !ciEnvironment(profileResolution.env) });
    if (found?.answer === "models") {
      if (valueAfter(cfgArgs, "--backend") === undefined) { cfgArgs.push("--backend", found.id); addedLine = found.id; }
      backend = await resolve();
    } else if (found?.refusal !== undefined) backend = { ok: false, message: found.refusal };
    else if (found !== undefined && options.asksForModel === true) { unlisted = found; dropRoute(cfgArgs); backend = withoutModel(); }
  }
  if (!backend.ok) {
    // `--model openai/gpt-4o-mini` with no --backend asks for openai, and OMEGA_CHAT_LIVE the gateway: name it, never
    // the echo placeholder.
    const setupBackend = chatProviderBackendId(isGatewayEndpointMissing(backend.message) ? "gateway" : requestedChatBackend(cfgArgs));
    // cfgArgs holds the saved model when it belongs to this backend. The resolver reads `auto` and "" as no model.
    const defaultModel = customProviderDefaultModel(setupBackend, profileResolution.env) ?? chatProviderDefaultModel(setupBackend);
    const typedModel = valueAfter(cfgArgs, "--model")?.trim() || defaultModel;
    const setupModel = typedModel.toLowerCase() === "auto" && defaultModel === CHAT_MODEL_PLACEHOLDER ? defaultModel : typedModel;
    const projectId = resolveProjectId(cfgArgs, workspaceRoot);
    const startupFailureKind = UNKNOWN_BACKEND_DETAIL.test(backend.message)
      ? "startup-unknown-backend" as const
      : isUnknownModelResolutionMessage(backend.message)
        ? "startup-unknown-model" as const
        : MISSING_MODEL_DETAIL.test(backend.message) ? "startup-missing-model" as const : "startup-auth-failure" as const;
    const setup = await import("./setup-surface.js"); const guidance = setup.buildChatSetupRequiredGuidance({
      workspaceRoot,
      projectId,
      config,
      backend: setupBackend,
      model: setupModel,
      hasMcpServers: (config.mcpServers?.length ?? 0) > 0,
      preactionDeny: config.preactionDeny === true,
      cause: startupFailureKind,
      detail: withProjectProfile(backend.message, sessionIo.profile),
      providerReady: false
    });
    const liveTerminalUx = buildChatStartupLiveTerminalUx({
      json,
      rich,
      usingReadline,
      backend: setupBackend,
      model: setupModel,
      status: "recovery",
      reason: startupFailureKind
    });
    const actionable = buildChatStartupActionableFailure({
      backend: setupBackend,
      model: setupModel,
      detail: withProjectProfile(backend.message, sessionIo.profile),
      env: profileResolution.env
    }, sessionIo.profile);
    const formatted = formatChatStartupFailureMessage(guidance, json, liveTerminalUx, actionable, setup.formatChatSetupRequiredGuidance).trim();
    const unknown = extractUnknownModelLine(backend.message);
    return {
      ok: false,
      message: !json && unknown !== undefined
        ? `${unknown}\n${UNKNOWN_MODEL_FIX}\n${formatted}`
        : formatted,
      actionable,
      context: {
        json,
        workspaceRoot,
        projectId,
        config,
        configDiagnostics: [...profileResolution.diagnostics, ...configLoad.diagnostics],
        cfgArgs: augmentChatArgsWithMemoryBlocksConfig(cfgArgs, config), // chat/memory-block-flag.ts
        rich,
        usingReadline,
        backend: setupBackend,
        model: setupModel,
        liveTerminalUx,
        guidance
      }
    };
  }
  const provider = backend.provider; if (backend.foundSignIn === true && valueAfter(cfgArgs, "--backend") === undefined) cfgArgs.push("--backend", backend.impliedBackend!); // `--model openai/x` found the ChatGPT sign-in
  // The id the backend resolved wins over the typed name it came from (`--model fable` runs claude-fable-5-1), so
  // everything keyed by the model reads that id. A full id, a route that names it, or no resolved id keeps the
  // `--model` value as it was. It is read trimmed, and an empty one counts as not given, so the gateway's header names
  // the id it sends for a padded or empty `--model` too.
  const typedModel = (backend.foundSignIn === true ? backend.model : undefined) ?? (backend.model === undefined && sessionIo.provider === undefined ? builtInBedrockModel(provider) : undefined) ?? ((backend.savedModelReplaced === true ? undefined : valueAfter(cfgArgs, "--model")?.trim()) || undefined); // `--model bedrock:<id>` runs <id>
  const autoModel = typedModel?.toLowerCase() === "auto";
  const effectiveTypedModel = autoModel ? undefined : typedModel;
  const requested = backend.model !== undefined ? chatRequestedModel(effectiveTypedModel, backend.model) : undefined;
  const model = requested?.model ?? effectiveTypedModel ?? backend.model ?? provider.id;
  const activeProviderId = provider.id; const respelled = io.provider === undefined ? respelledModelLine(valueAfter(cfgArgs, "--model") ?? profileResolution.env[chatProviderCatalogEntryForBackend(valueAfter(cfgArgs, "--backend") ?? "")?.modelEnv ?? ""], model) : undefined; if (respelled !== undefined) (options.onNotice ?? writeStderrNotice)(respelled); const payerLine = savedSignInLine(args, config.backend, { env: profileResolution.env }) ?? leftSavedProviderLine(savedProviderLeft(args, config.backend), provider, profileResolution.env); const choiceLine = addedLine !== undefined ? storedChatChoiceLine({ vendor: addedLine, endpointModel: model, usedLast: false }, model) : storedChoice !== undefined ? storedChatChoiceLine(storedChoice, model) : io.provider === undefined ? refusedKeyInUseLine(provider, model, io.env ?? process.env) : undefined;
  const requestedBackend = valueAfter(cfgArgs, "--backend")?.trim() || undefined;
  const backendId = chatProviderBackendId(valueAfter(cfgArgs, "--backend"));
  const chatVendor = chatProviderVendor(valueAfter(cfgArgs, "--backend"));
  const liveTerminalUx = buildChatStartupLiveTerminalUx({
    json,
    rich,
    usingReadline,
    backend: backendId,
    model,
    status: "ready",
    reason: "startup-resolved"
  }); const projectModel = json ? projectModelLine({ cfgArgs, model, env: profileResolution.env }) : undefined;
  return {
    ok: true,
    runtime: {
      json,
      workspaceRoot,
      config,
      configDiagnostics: [...profileResolution.diagnostics, ...configLoad.diagnostics],
      cfgArgs: augmentChatArgsWithMemoryBlocksConfig(cfgArgs, config), // chat/memory-block-flag.ts
      rich,
      usingReadline,
      provider,
      model,
      ...(autoModel ? { autoModel: true } : {}),
      ...(requested !== undefined ? { requestedModel: requested.name } : {}), ...(projectModel !== undefined ? { projectModelLine: projectModel } : {}),
      activeProviderId,
      chatVendor, ...(io.provider === undefined ? boundChatRoute(backend.route, backendId, activeProviderId) : {}),
      ...(backend.resolvedCredentialVendor !== undefined ? { resolvedCredentialVendor: backend.resolvedCredentialVendor } : {}), ...(backend.credentialHome !== undefined ? { credentialHome: backend.credentialHome } : {}), ...(backend.modelRoute !== undefined ? { modelRoute: backend.modelRoute } : {}), ...(backend.loginMethod !== undefined ? { loginMethod: backend.loginMethod } : {}),
      liveTerminalUx,
      requestedBackend, ...(backend.impliedBackend !== undefined ? { impliedBackend: backend.impliedBackend } : {}), ...(choiceLine !== undefined ? { storedChoiceLine: choiceLine } : {}), ...(io.provider === undefined && payerLine !== undefined ? { payerLine } : {}),
      keylessFallback: backend.keylessFallback === true, ...(unlisted !== undefined ? { unlisted } : {})
    }
  };
}

export function buildChatStartupLiveTerminalUx(input: {
  readonly json: boolean;
  readonly rich: boolean;
  readonly usingReadline: boolean;
  readonly backend: string;
  readonly model: string;
  readonly status: ChatStartupLiveTerminalUx["status"];
  readonly reason: ChatStartupLiveTerminalUx["reason"];
}): ChatStartupLiveTerminalUx {
  const blocked = input.status === "recovery";
  return {
    protocol: CHAT_STARTUP_LIVE_TERMINAL_UX_PROTOCOL,
    source: "startup-runtime",
    status: input.status,
    reason: input.reason,
    backend: input.backend,
    model: input.model,
    terminal: {
      json: input.json,
      rich: input.rich,
      usingReadline: input.usingReadline
    },
    loading: {
      phases: CHAT_STARTUP_LOADING_PHASES,
      terminalStates: CHAT_STARTUP_TERMINAL_STATES,
      startupState: blocked ? "setup-required" : "backend-ready",
      firstTurnState: "waiting",
      activeTurnStatusline: "status=<queued|running|streaming|retrying|blocked>",
      clearsBeforeStreamingText: true,
      transitions: [
        {
          from: "startup",
          event: "startup-auth-failure",
          to: "recovery",
          terminalState: "recovery",
          visible: "model turns are blocked and setup recovery commands stay visible"
        },
        {
          from: "startup",
          event: "backend-resolved",
          to: "waiting",
          terminalState: "queued",
          visible: "first submitted prompt shows waiting activity and a queued statusline"
        },
        {
          from: "waiting",
          event: "model-started",
          to: "thinking",
          terminalState: "running",
          visible: "activity line updates from waiting to thinking"
        },
        {
          from: "thinking",
          event: "tool-call-started",
          to: "tool",
          terminalState: "running",
          visible: "activity line names the running tool and keeps queue state visible"
        },
        {
          from: "thinking",
          event: "answer-delta",
          to: "composing",
          terminalState: "streaming",
          visible: "transient activity clears before assistant text streams"
        },
        {
          from: "thinking",
          event: "transient-error",
          to: "retrying",
          terminalState: "retrying",
          visible: "bounded retry attempt and compact error are visible"
        },
        {
          from: "retrying",
          event: "attempts-exhausted",
          to: "recovery",
          terminalState: "recovery",
          visible: "turn stops in recovery with explicit retry and inspect commands"
        },
        {
          from: "blocked",
          event: "operator-recovers",
          to: "ready",
          terminalState: "ready",
          visible: "operator chooses retry, rewind, status, or a new prompt"
        }
      ]
    },
    streaming: {
      firstTextAction: "clear-transient-activity-line",
      statusline: "status=streaming",
      finalRender: "append-missing-suffix-only",
      duplicateStreamedText: false
    },
    activeTurn: {
      active: false,
      nextTurn: 1,
      queueChip: "hidden-until-active-or-queued",
      queueCounts: {
        queued: 0,
        nextTurnInputs: 0,
        afterTurnCommands: 0
      },
      promptText: "queue-next-turn",
      modelTurnSlash: "queue-next-turn",
      unknownSlash: "queue-next-turn",
      commandOnlySlash: "drain-after-active-turn",
      immediateInspectSlash: "live-inspect",
      stopCancel: "abort-active-turn-not-queued",
      recoveryCommands: CHAT_ACTIVE_TURN_RECOVERY_COMMANDS
    },
    recovery: {
      afterFailureStatus: "recovery",
      afterInterruptStatus: "recovery",
      statusline: "status=recovery",
      automaticReplay: false,
      previewCommand: "/retry --json",
      modelTurnCommand: "/retry",
      inspect: ["/activity --json", "/now --json", "/queue --json", "/status --json", "/history --json", "/last"],
      stop: CHAT_STARTUP_STOP_COMMANDS,
      commands: CHAT_FAILURE_RECOVERY_COMMANDS
    },
    startupRemediation: {
      modelTurns: blocked ? "blocked-until-setup" : "allowed-after-startup",
      firstRun: ["/instructions --json", "/onboarding --json"],
      setup: ["/setup check --json", "/setup verify --json", "/setup smoke --json"],
      retryStartup: "retry-start",
      message: blocked
        ? "Model turns stay blocked until setup/auth is fixed; retry-start reruns startup resolution."
        : "Startup is resolved; the first model turn begins in waiting state with visible recovery commands."
    },
    visibleIn: ["/activity --json", "/now --json", "/queue --json", "/status --json", "/actions --json"],
    safety: {
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

function formatChatStartupFailureMessage(
  guidance: ChatSetupRequiredGuidance,
  json: boolean,
  liveTerminalUx: ChatStartupLiveTerminalUx,
  actionable: ChatStartupActionableFailure, formatGuidance: (typeof import("./setup-surface.js"))["formatChatSetupRequiredGuidance"]
): string {
  if (json) {
    // `--json` stays a single parseable object — the actionable block is a FIELD here, never text
    // wrapped around the JSON (`chat-command.test.ts` parses this output).
    return `${JSON.stringify({ ...missingModelRefusal(guidance, actionable), setupRequired: guidance, startupLiveTerminalUx: liveTerminalUx, startupActionable: actionable })}\n`;
  }
  // The answer first, the receipts after: a human reading top-down now hits the cause and the fix
  // before the ~60 lines of protocol receipt, instead of after them.
  return [
    formatChatStartupActionableFailure(actionable),
    formatGuidance(guidance, false).trimEnd(),
    formatChatStartupLiveTerminalUx(liveTerminalUx)
  ].join("");
}

function formatChatStartupLiveTerminalUx(receipt: ChatStartupLiveTerminalUx): string {
  return [
    "",
    "  live terminal UX:",
    `    receipt       ${receipt.protocol}`,
    `    state         ${receipt.reason} -> ${receipt.status}; active turn=${receipt.activeTurn.active ? "yes" : "no"}`,
    `    loading       ${receipt.loading.phases.join(" -> ")}`,
    `    terminal      ${receipt.loading.terminalStates.join(" -> ")}`,
    `    streaming     ${receipt.streaming.firstTextAction} | final ${receipt.streaming.finalRender}`,
    `    active turn   prompt=${receipt.activeTurn.promptText} | command-only=${receipt.activeTurn.commandOnlySlash} | stop=${receipt.activeTurn.stopCancel}`,
    `    recovery      preview ${receipt.recovery.previewCommand} | run ${receipt.recovery.modelTurnCommand} | inspect ${receipt.recovery.inspect.join(" | ")}`,
    `    startup fix   ${receipt.startupRemediation.firstRun.join(" then ")} | setup ${receipt.startupRemediation.setup.join(" | ")} | ${receipt.startupRemediation.retryStartup}`,
    "    safety        local receipt only | no shell | no writes | no live network | no model turn",
    ""
  ].join("\n");
}

/** What starts the gateway backend: an endpoint, and a key only when that endpoint asks for one. */
export const GATEWAY_ENDPOINT_FIX = "set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key)";

/**
 * The exit code of a one-shot chat whose start failed: 2, a usage error, when the backend (from `--backend` or a saved
 * config) is a name the chat does not know, so nothing was run; else 1, as before.
 */
export function chatStartupFailureExitCode(context: Pick<ChatStartupFailureContext, "guidance">): 1 | 2 {
  const detail = context.guidance?.detail?.trim().split("\n")[0]?.trim() ?? "";
  return UNKNOWN_BACKEND_DETAIL.test(detail) ? 2 : 1;
}

/**
 * A backend name as a startup card or its `--json` record shows it: `shown(name)` when the name is
 * a word within a typo of a known backend, one the user added too, else `notShown("the backend name given (not shown)")`,
 * so a key or a passphrase given as `--backend`, or saved as the backend, is never repeated.
 */
export function chatBackendNameForCard(backend: string, shown: (name: string) => string, notShown: (text: string) => string, env: NodeJS.ProcessEnv = process.env): string {
  const name = shownProviderName(backend, chatBackendNames(env));
  return name !== undefined ? shown(name) : notShown(providerNameNotShown("backend"));
}
import { augmentChatArgsWithMemoryBlocksConfig } from "./memory-block-flag.js"; // L4k, appended so no line above moves
import { isClaudeCodeNotFoundDetail } from "./claude-code-backend.js"; // appended so no cited line above moves

/** What puts a project's models.json provider in use, for a start refused because it waits for the person's answer. */
export const CONFIRM_PROVIDER_FIX = "omega permissions trust-directory trusted   (run it in this folder, at a terminal; it shows the address and asks)";
import { CHAT_MODEL_PLACEHOLDER } from "./provider-catalog-data.js"; // appended so no line above moves
import { projectModelLine } from "./project-model-notice.js";
import { backendNamedIn } from "./backend-resolution.js"; import { builtInBedrockModel } from "./bedrock-backend.js"; // appended so no line above moves
import { withProjectProfile } from "./project-profile.js"; // appended so no line above moves
export { withProjectProfile };
import { addedEndpointChoice, personChatChoice, refusedKeyInUseLine, storedChatChoiceLine } from "./unnamed-model.js";

/**
 * The launch chose the profile of this chat (`io.profile`), and its provider and home with it. A trust answer given
 * after that makes the project's own profile valid, and this chat still keeps the one of its launch: a provider of one
 * profile and the keys of another do not start. The line says so, on stderr when no screen shows it, and says nothing
 * sure about the next chat, because an answer for this session only is not saved.
 */
function launchProfileEnvironment(
  workspaceRoot: string,
  io: ChatCommandIo,
  onNotice: (line: string) => void = writeStderrNotice
): ReturnType<typeof resolveChatProfileEnvironment> {
  const env = io.env ?? process.env;
  const now = resolveChatProfileEnvironment(workspaceRoot, env);
  if (io.profile === undefined || now.profile.source !== "project") return now;
  const own = io.profile.name, project = now.profile.name;
  onNotice(`This chat runs in the ${own} profile, because the folder was not trusted when it started. To use the project's profile, ${project}, start again once the trust answer is saved, or start with OMEGA_PROFILE=${project}.`);
  return { env, profile: io.profile, diagnostics: [] };
}

/** The environment of the profile this chat runs in: the one its launch chose, whatever trust answer came since, else the folder's. */
export function runningChatEnvironment(workspaceRoot: string, io: Pick<ChatCommandIo, "env" | "profile">): NodeJS.ProcessEnv {
  const env = io.env ?? process.env;
  return io.profile !== undefined ? env : resolveChatProfileEnvironment(workspaceRoot, env).env;
}
import type { ChatModelRoute } from "./backend-resolution.js";
import type { ManagedLoginMethod } from "./managed-settings.js";

/** Takes `--backend` and `--model` out: the chat runs on no model until the person names one. */
function dropRoute(args: string[]): void {
  for (let at = args.length - 1; at >= 0; at -= 1) {
    if (/^--(?:backend|model)=/u.test(args[at]!)) args.splice(at, 1);
    else if (args[at] === "--backend" || args[at] === "--model") args.splice(at, 2);
  }
}

/** `overlayBackendUnavailable`'s wording for a provider of the person's own that has no model yet. */
const MISSING_MODEL_DETAIL = /^provider \S+ is not in use: no models yet\b/u;

/** The fields 1.9.0 printed for a provider without a model, which it took for an unknown backend: scripts read them. */
function missingModelRefusal(guidance: ChatSetupRequiredGuidance, actionable: ChatStartupActionableFailure): object {
  return guidance.cause === "startup-missing-model" ? { ok: false, cause: guidance.cause, error: actionable.summary } : {};
}

/**
 * The route a chat runs on. The launch names it with `--backend` or a saved backend; every other start (a gateway sign-in,
 * OMEGA_CHAT_LIVE, `--model <provider>/<model>`, a Vertex key, `--model auto`) reports its own. A provider nobody named here
 * is not the echo demo either: it gets a route `/model` stays on.
 */
function boundChatRoute(route: string | undefined, backendId: string, providerId: string): { readonly boundRoute?: string } {
  if (route !== undefined) return { boundRoute: route };
  if (backendId !== "echo") return { boundRoute: backendId };
  return providerId === "echo" ? {} : { boundRoute: `${providerId}/unnamed` };
}
import { startedWithArgs } from "./kept-backend.js"; import { argsWithNamedProvider, savedProviderLeft, savedSignInLine } from "./line-model-target.js";
import { leftSavedProviderLine } from "./saved-payer.js";

/** The card for a name whose service closed or moved: the new address and how to add it, or the other backends. */
function goneProviderFailure(gone: GoneProvider, env: NodeJS.ProcessEnv): ChatStartupActionableFailure {
  return {
    summary: gone.what,
    fixes: gone.moved !== undefined
      ? [{ label: "next", text: `add the new address: ${gone.moved.add}` }, { label: "then", text: gone.moved.chat }]
      : [{ label: "next", text: "start again with another --backend <name>, one of:" }, { label: "backends", text: backendChoicesLine(72, env) }]
  };
}
import { SEND_IT_YOURSELF } from "../connect/saved-key-address.js";
import { goneProvider, goneProviderOfModel, type GoneProvider } from "../gone-provider.js"; import { chatBackendNames } from "../backend-name-refusal.js"; // appended so no line above moves
import { wordToCopy } from "../copy-line.js";
import { KEYLESS_FALLBACK_SCRIPT_NOTICE, withoutModel } from "./backend-resolution.js";
import { OMEGA_LOCAL_ONLY_REFUSAL } from "../local-only-guard.js"; import type { UnlistedService } from "./unlisted-service.js"; import { respelledModelLine } from "../providers/typed-model-id.js"; import { ciEnvironment } from "./directory-trust-line-card.js"; // appended so no line above moves

/** `OpenAI`: the name of a service without the note in brackets. */
const makerOf = (backend: string): string => (chatProviderCatalogEntryForBackend(backend)?.label ?? backend).replace(/ \(.*\)$/u, "");
