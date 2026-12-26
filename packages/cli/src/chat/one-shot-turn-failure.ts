/**
 * A failed turn when the prompt was given as an argument (`omega chat --backend ollama --model qwen2.5:3b "hello"`).
 *
 * That launch is one turn: when the model call fails after a good start (the model does not exist, the key is
 * wrong, the server is down), chat has nothing left to run. The interactive recovery copy ("the session is still
 * alive", "/retry starts a fresh model turn") would point at a prompt that is gone. This module says what failed,
 * in the provider's own words, the fix for that cause, and the commands that work from the shell: fix it and run
 * the same command again, or reopen the saved session with the same backend and model
 * (`omega chat --session <id> --backend ollama --model qwen2.5:3b`), with the message in its transcript. A bare
 * `omega chat --continue` would reopen it on the configured default backend, often the offline echo model, so the
 * resume command carries the launch's own --backend and --model. The caller exits 1.
 */
import { VENDOR_PROFILES } from "../connect/backend.js"; import { inspectFastAuthStatus } from "../startup-fast-path.js";
import { TOOL_CALLS_ON_FIX, hasStatusCode, isAccountLimitError, isAuthError, isBareForbidden, isModelUnavailableError, isNetworkError, isQuotaError, isRateLimitError, isUsageLimitError, isWithoutCopilotPlan, moreTimeSetting, toolsRefusal, withoutQuotedText } from "./auth-error-hint.js";
import { hadBegun, isHeldOpen } from "./held-open-words.js"; import { isContextWindowFullError } from "./context-window-full.js"; import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { requestedChatBackend } from "./requested-backend.js"; import { countsByTheMinute, forHowLong, LONGEST_NAMED_WAIT_MS, waitInWords } from "./asked-wait.js";
import type { PathsAre } from "./shown-secrets.js"; import { safeTuiDetailText } from "./tui/error-safety.js";
import { oneLine, truncateText, valueAfter } from "./utils.js";

export type OneShotTurnFailureCause = "credential" | "model-not-found" | "unreachable" | "rate-limit" | "quota" | "connection-dropped" | "other";

export interface OneShotTurnFailureInput {
  /** The provider error, as the turn raised it. */
  readonly message: string;
  /** The backend the launch asked for (`--backend`, or the vendor prefix of `--model`); undefined when none was named. */
  readonly backend?: string;
  readonly model: string;
  /** The wait the provider asked for, in milliseconds; 0 when it named none. */
  readonly askedWaitMs?: number;
  /** The session that holds the failed message; undefined when nothing was saved. */
  readonly sessionId?: string;
  /** The shell command that reopens that session on the launch's backend and model (see {@link oneShotFailureContext}). */
  readonly resume?: string; /** What of the launch cannot stand in that command (go-on-command.ts). */ readonly resumeNote?: string;
  /** True when the connection dropped after part of the answer arrived. */
  readonly answerCut?: boolean;
  /** The command that renews the stored account sign-in of that backend; undefined when it runs on an API key. */
  readonly signIn?: string; /** Set for the record of `--json`: a script reads it, so it keeps the cause and the fix it had. stderr has the better one. */ readonly record?: true;
}

export interface OneShotTurnFailure {
  readonly protocol: "omega-chat-one-shot-turn-failure/v0";
  readonly status: "failed";
  readonly summary: string;
  readonly cause: { readonly kind: OneShotTurnFailureCause; readonly detail: string };
  readonly fix: string;
  /** Shell commands, in the order to try them. Never a slash command: there is no session to type it into. */
  readonly next: readonly string[];
  readonly session?: { readonly id: string; readonly resume: string; readonly note?: string };
}

const NOT_FOUND = /(^|[^0-9])404([^0-9]|$)|not[_ ]found|unknown model|no such model|does not exist|invalid model|decommissioned|reached its end of life/iu;

/** The longest error text read with one pattern; a longer one is cut at its brackets. */
const PATTERN_CHARS = 16_384;

/** The status, the JSON body and the note after it in `Model provider x failed: 401 {"error":{...}} Note`. */
function statusAndJson(flat: string): { readonly status: string; readonly json: string; readonly note: string } | undefined {
  if (flat.length <= PATTERN_CHARS) {
    const body = /(?:^|\s)(\d{3})\s*(\{.*\}|\[.*\])(\s+[A-Z].*)?\s*$/u.exec(flat);
    return body === null ? undefined : { status: body[1]!, json: body[2]!, note: (body[3] ?? "").trim() };
  }
  const last = Math.max(flat.lastIndexOf("}"), flat.lastIndexOf("]"));
  const start = (flat[last] === "}" ? /(?:^|\s)(\d{3})\s*(?=\{)/u : /(?:^|\s)(\d{3})\s*(?=\[)/u).exec(flat);
  const note = flat.slice(last + 1);
  if (start === null || !/^(?:\s+[A-Z]|\s*$)/u.test(note)) return undefined;
  return { status: start[1]!, json: flat.slice(start.index + start[0].length, last + 1), note: note.trim() };
}

/** The provider's own words: `401 Incorrect API key provided: ...` from `Model provider x failed: 401 {"error":{...}}`. */
export function oneShotFailureDetail(message: string, paths: PathsAre = "shown"): string {
  const flat = oneLine(message), inWords = (text: string): string => truncateText(safeTuiDetailText(text, Number.MAX_SAFE_INTEGER, paths), 300);
  const body = statusAndJson(flat);
  if (body !== undefined) {
    try {
      const parsed = JSON.parse(body.json) as { error?: { message?: unknown } | string; message?: unknown };
      const text = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? vendorReplyMessage(parsed);
      if (typeof text === "string" && text.trim().length > 0) {
        return inWords(`${body.status} ${oneLine(text)}${body.note === "" ? "" : ` (${body.note})`}`);
      }
    } catch {
      // Not JSON after all: the whole line below.
    }
  }
  const stripped = errorPage(flat) ?? flat.replace(/^Model provider \S+ failed:\s*/u, "");
  return inWords(stripped.length > 0 ? stripped : "the provider returned an empty error");
}

export function classifyOneShotTurnFailure(reply: string, record?: true): OneShotTurnFailureCause {
  const message = withoutQuotedText(reply); if (isAuthError(message, record !== true)) return "credential";
  if (isQuotaError(message) || (record !== true && isAccountLimitError(message))) return "quota";
  if (isRateLimitError(message)) return "rate-limit";
  if (isNetworkError(message)) return "unreachable";
  if (NOT_FOUND.test(message) || isModelUnavailableError(message)) return "model-not-found";
  return "other";
}

export function buildOneShotTurnFailure(input: OneShotTurnFailureInput): OneShotTurnFailure {
  const kind = input.answerCut === true ? "connection-dropped" : classifyOneShotTurnFailure(input.message, input.record);
  const resume = input.sessionId === undefined ? undefined : input.resume ?? goOnCommand({ session: input.sessionId }).command, note = input.resumeNote ?? "";
  const refusal = kind === "model-not-found" ? modelRequestRefusal(input.message) : undefined;
  const refused = refusal === undefined ? undefined : modelRequestRefusalAdvice(refusal, input.model);
  const detail = refused?.detail ?? oneShotFailureDetail(input.message, "masked"); // it often ends in a log
  const entry = chatProviderCatalogEntryForBackend(input.backend);
  const backend = entry?.backend ?? input.backend?.trim().toLowerCase();
  const name = backend ?? "the model backend";
  const again = "then run this command again";
  const moreTime = moreTimeSetting(input.message);
  const fixes: { fix: string; next: string[] } = (() => {
    if (isHeldOpen(input.message)) return { fix: `${hadBegun(input.message) ? "The provider stopped in its answer and only held the request open" : "The provider only held the request open and sent no word of an answer. It may be busy"}. Run this command again, or with another model (\`omega models\` lists them).${moreTime === undefined ? "" : ` To wait longer, set ${moreTime} to more milliseconds.`}`, next: ["omega models"] };
    if (moreTime !== undefined) return { fix: `The model took longer than Omega waits. Set ${moreTime} to more milliseconds, or to 0 for no limit, ${again}.`, next: [] };
    switch (kind) {
      case "credential":
        if (input.signIn !== undefined) {
          return { fix: `${name} no longer accepts your sign-in. Sign in again with \`${input.signIn}\`, ${again}.`, next: [input.signIn] };
        }
        if (input.record !== true && entry?.vendor === "github-copilot") return { fix: `${name} refused this token (${entry.apiKeyEnv}, or a stored one). Sign in with \`omega login github-copilot --oauth\`, or use a token that Copilot takes, ${again}.`, next: ["omega login github-copilot --oauth"] };
        return entry?.credential === "omega-connect"
          ? { fix: `${name} refused the key. Store a working one with \`omega login ${entry.backend} --api-key\`${entry.apiKeyEnv !== undefined ? ` (or set ${entry.apiKeyEnv})` : ""}, ${again}.`, next: [`omega login ${entry.backend} --api-key`] }
          : entry?.credential === "service-account" && entry.apiKeyEnv !== undefined
            ? { fix: `${name} refused the credential. Point ${entry.apiKeyEnv} at a service-account key file that can use this model, ${again}.`, next: [] }
            : { fix: `${name} refused the credential. Fix it, ${again}.`, next: [] };
      case "model-not-found":
        if (refused !== undefined) return { fix: refused.fix, next: [...refused.next] };
        return backend === "ollama"
          ? { fix: `Ollama has no model named "${input.model}". Download it with \`ollama pull ${wordToCopy(input.model, "MODEL")}\`, or pick one that \`ollama list\` shows, ${again}.`, next: [`ollama pull ${wordToCopy(input.model, "MODEL")}`, "ollama list"] }
          : isModelUnavailableError(input.message)
            ? { fix: `${name} says "${input.model}" is not available on this account. Pick another model (\`omega models\` lists them) or check that the account's plan includes it, ${again}.`, next: ["omega models"] }
            : { fix: `${name} has no model named "${input.model}". \`omega models\` lists the model ids this install knows; run this command again with one of them.`, next: ["omega models"] };
      case "unreachable":
        return entry?.vendor !== undefined && VENDOR_PROFILES[entry.vendor].keyless === true
          ? { fix: `Omega could not reach the ${name} server. Start it${backend === "ollama" ? " (`ollama serve`), or point OLLAMA_HOST at it" : ""}, ${again}.`, next: backend === "ollama" ? ["ollama serve"] : [] }
          : { fix: `Omega could not reach ${name}. Check the network connection, ${again}.`, next: [] };
      case "rate-limit":
        if (input.record !== true && input.askedWaitMs !== undefined && input.askedWaitMs > LONGEST_NAMED_WAIT_MS && hasStatusCode(input.message, "429") && !/overloaded/iu.test(input.message) && !countsByTheMinute(input.message)) return { fix: `The limit of the ${name} account is used up ${forHowLong(input.askedWaitMs)}. Wait that long, or use another provider with --backend, ${again}.`, next: [] };
        return { fix: `${name} is rate-limiting or overloaded. ${input.askedWaitMs ? `The provider asks to wait ${waitInWords(input.askedWaitMs)}. Wait that long` : "Wait a minute"}, ${again}.`, next: [] };
      case "quota":
        if (input.record !== true && isUsageLimitError(input.message)) return { fix: `The plan of the ${name} account has reached its usage limit. ${input.askedWaitMs ? `It is used up ${forHowLong(input.askedWaitMs)}. Wait that long` : "Wait until it resets"}, or use another ${/ for this model\.$/u.test(input.message.trim()) ? "model with --model" : "provider with --backend"}, ${again}.`, next: [] };
        if (input.record !== true && input.askedWaitMs) return { fix: `The limit of the ${name} account is used up ${forHowLong(input.askedWaitMs)}. Wait that long, or use another provider with --backend, ${again}.`, next: [] };
        if (input.record !== true && isAccountLimitError(input.message)) return { fix: `The limit of the ${name} account is used up. Raise it with the provider, or use another provider with --backend, ${again}.`, next: [] };
        return { fix: `The ${name} account is out of credit or quota. Add credit with the provider, ${again}.`, next: [] };
      case "connection-dropped":
        return resume !== undefined
          ? { fix: `To go on from the part that arrived, run \`${resume} "continue"\`. To ask again, run this command again.`, next: [`${resume} "continue"`] }
          : { fix: "Run this command again.", next: [] };
      default: {
        const message = withoutQuotedText(input.message);
        if (isContextWindowFullError(message)) return { fix: "The chat, or this message, is longer than the model can read at once. Reopen the chat and type /compact, or /rewind until the long message is gone. Or send a shorter message in a new chat.", next: [] };
        if (input.record !== true && isWithoutCopilotPlan(message)) return { fix: `Start a Copilot plan for this GitHub account, or sign in with one that has it: \`omega login github-copilot --oauth\`, ${again}.`, next: ["omega login github-copilot --oauth"] };
        if (input.record !== true && isBareForbidden(message) && entry?.credential === "omega-connect") {
          const renew = input.signIn ?? `omega login ${entry.backend} --api-key`;
          return { fix: `${name} gives no reason. The ${input.signIn === undefined ? "key" : "sign-in"} may be wrong, or it may not use "${input.model}". Renew it with \`${renew}\`, or choose another model with --model, ${again}.`, next: [renew] };
        }
        const refusedTools = toolsRefusal(message); // Scripts read these words: the other wordings of "no tools" are named beside them (known-turn-cause.ts).
        const tools = refusedTools === "model" && !/\bdoes not support tools\b/iu.test(message) ? undefined : refusedTools;
        if (tools === "server") return { fix: `S${TOOL_CALLS_ON_FIX.slice(1)}, ${again}.`, next: [] };
        if (tools === "model" && backend === "ollama") {
          return { fix: "Omega works with tools, and this model has none. Download one that has (`ollama pull qwen3:4b`), then run this command again with --model qwen3:4b.", next: ["ollama pull qwen3:4b"] };
        }
        if (tools === "model") return { fix: `Omega works with tools, and this model has none. Run this command again with a model that can call tools.`, next: [] };
        return { fix: otherFailureFix(input.message, name, input.model, again), next: [] };
      }
    }
  })();
  return {
    protocol: "omega-chat-one-shot-turn-failure/v0",
    status: "failed",
    summary: kind === "connection-dropped"
      ? `${cutAnswerHeadline(input.message)} ${resume !== undefined ? "The part that arrived is saved in the session, and" : "The part that arrived was not saved, and"} chat has exited.${andThen(note)}`
      : resume !== undefined
      ? `The message was not answered, and chat has exited. It is saved: after the fix, ${resume} reopens the session.${andThen(note)}`
      : "The message was not answered, and chat has exited.",
    cause: { kind, detail },
    fix: fixes.fix,
    next: [...fixes.next, ...(resume !== undefined ? [resume] : [])],
    ...(input.sessionId !== undefined && resume !== undefined ? { session: { id: input.sessionId, resume, ...(note !== "" ? { note } : {}) } } : {})
  };
}

/** The human block: what failed, the fix, and where the message is kept. Printed once; the caller exits 1. */
export function formatOneShotTurnFailure(failure: OneShotTurnFailure): string {
  if (failure.cause.kind === "connection-dropped") {
    return ["", `  ✗ ${cutAnswerHeadline(failure.cause.detail)}`, `  Cause: ${failure.cause.detail}`, ...(failure.session !== undefined
      ? [`  The part shown above is saved in session ${failure.session.id}.${andThen(failure.session.note)}`] : ["  The message was not saved."]), `  Next: ${failure.fix}`, ""].join("\n");
  }
  return [
    "",
    `  ✗ The message failed: ${failure.cause.detail}`,
    `  Fix: ${failure.fix}`,
    ...(failure.session !== undefined
      ? [`  The message is saved in session ${failure.session.id}. After the fix, \`${failure.session.resume}\` reopens it.${andThen(failure.session.note)}`]
      : ["  The message was not saved."]),
    ""
  ].join("\n");
}

/**
 * What the failure needs from the chat loop: the backend the launch asked for, the model, the session that holds
 * the message (none when the session store failed and the session is ephemeral), and the command that reopens
 * that session with the launch's own --backend and --model, so the reopened session talks to the same model.
 */
export function oneShotFailureContext(
  args: readonly string[],
  model: string,
  sessionId: string,
  sessionRecordId: string,
  env: NodeJS.ProcessEnv = process.env
): Omit<OneShotTurnFailureInput, "message"> {
  const backend = requestedChatBackend(args);
  const signIn = accountSignInCommand(args, backend, env);
  const saved = !sessionRecordId.startsWith("chat-ephemeral-");
  const goOn = goOnCommand({
    session: sessionId, route: { backend: valueAfter(args, "--backend"), model: valueAfter(args, "--model") }
  });
  return {
    ...(backend !== undefined ? { backend } : {}),
    model: modelOnBackend(args, model),
    ...(signIn !== undefined ? { signIn } : {}),
    ...(saved ? { sessionId, resume: goOn.command, ...(goOn.note !== "" ? { resumeNote: goOn.note } : {}) } : {})
  };
}

/**
 * How to renew the account sign-in stored for a backend: the way it was stored, `--oauth` or `--reuse`. Undefined
 * when the launch sent a key instead: `--model openai/<model>` (also `gpt/` and `codex/`) runs on the OpenAI API,
 * which takes no account. `openai/codex/<model>` and a model without a prefix run on the account.
 */
function accountSignInCommand(args: readonly string[], backend: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential !== "omega-connect" || entry.vendor === undefined) return undefined;
  const model = valueAfter(args, "--model")?.trim().toLowerCase() ?? "";
  if (entry.vendor === "openai" && ["openai/", "gpt/", "codex/"].some((prefix) => model.startsWith(prefix) && !model.startsWith("codex/", prefix.length))) {
    return undefined;
  }
  const stored = inspectFastAuthStatus(env, undefined, [entry.vendor], keysForbidden(env)).vendors.find((status) => status.vendor === entry.vendor);
  if (stored?.source !== "store" || stored.authMode !== "oauth") return undefined;
  return `omega login ${entry.backend} ${stored.credentialSource === "reuse" ? "--reuse" : "--oauth"}`;
}

/**
 * The model id the backend was asked for. `--model ollama/qwen2.5:3b` with no --backend runs `qwen2.5:3b` on ollama,
 * so the fix says `ollama pull qwen2.5:3b`, not `ollama pull ollama/qwen2.5:3b`. With --backend the id is passed whole
 * (`--backend openrouter --model openai/gpt-4o-mini` is an OpenRouter model id).
 */
function modelOnBackend(args: readonly string[], model: string): string {
  const slash = model.indexOf("/");
  if (valueAfter(args, "--backend") !== undefined || slash <= 0) return model;
  const entry = chatProviderCatalogEntryForBackend(model.slice(0, slash));
  return entry === undefined ? model : wholeModelId(entry.vendor ?? entry.backend, model.slice(slash + 1)) ?? model.slice(slash + 1);
}

import { cutAnswerHeadline } from "./cut-answer.js";

/** The next step for a failure without a class of its own: its status or wording says whether waiting, another model or the network can help. */
function otherFailureFix(message: string, name: string, model: string, again: string): string {
  const status = /(?:^|\bfailed: )([45]\d\d)\b/u.exec(oneLine(message))?.[1];
  if (status?.startsWith("5") === true) return `The fault is at ${name}, or at a proxy on the way to it. Wait a minute, ${again}.`;
  if (status === "403") return `${name} does not let this account use "${model}". Allow it in the account, or choose another model with --model, ${again}.`;
  if (/\bstream (?:interrupted|terminated|stalled)\b/iu.test(message)) return "The connection ended before the answer was complete. Run this command again. If it happens every time, look at the network connection and any proxy.";
  if (/no user-visible content/iu.test(message)) return "The model sent back an empty answer. Run this command again, or choose another model with --model.";
  return `Fix the cause above, ${again}.`;
}

/** A gateway's or proxy's HTML error page, as its status alone; `undefined` for any other text. */
function errorPage(flat: string): string | undefined {
  const status = /(?:^|\s)(\d{3})\s*<(?:!doctype|html)\b/iu.exec(flat)?.[1];
  return status === undefined ? undefined : `${status} with a web page in place of an answer`;
}

import { modelRequestRefusal, modelRequestRefusalAdvice } from "./model-request-refusal.js"; import { wholeModelId } from "../providers/typed-model-id.js"; import { vendorReplyMessage } from "../model-network-error.js"; // last, so the documented line numbers above stay right
import { keysForbidden } from "../connect/own-address.js";
import { wordToCopy } from "../copy-line.js"; import { andThen, goOnCommand } from "./go-on-command.js";
