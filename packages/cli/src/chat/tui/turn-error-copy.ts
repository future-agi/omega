/**
 * Operator-facing copy for a failed TUI turn.
 *
 * `safeTuiError` keeps a stable code and redacts secrets, but its one-size tail
 * ("Check the connection and configuration") is wrong for auth, unknown models,
 * and sandbox denials. Line-mode already classifies those via `decorateTurnError`;
 * this module is the TUI wrapper so the transcript and the failure notification
 * share one honest "what happened + what to do next".
 */
import { DecisionProjectionError } from "../decision-surface-projection.js";
import {
  isUnknownModelResolutionMessage,
  UNKNOWN_MODEL_FIX,
} from "../backend-resolution.js";
import { DECLINED_WRITE_REFUSAL_PREFIX, ModelRequestTooLargeError } from "@omega/core";
import { APPROVAL_CHOSE_DENY_MARK, APPROVAL_NO_ANSWER_MARK, SANDBOX_REFUSED_BEFORE_PROMPT, withoutScriptDeniedNextStep } from "../approval-decline-copy.js";
import {
  CLASSIFIED_TURN_FAILURE_HEADLINES,
  decorateTurnError,
  formatTlsSetupCard,
  isNetworkError,
  tlsVerificationProblem, withoutQuotedText,
  providerTurnDiagnostic,
  providerUsageStatusFromError,
  type TurnErrorContext,
} from "../auth-error-hint.js";
import { PLAN_MODE_REFUSAL_PREFIX } from "../operator-state.js";
import { localServerNotRunning } from "../../model-network-error.js";
import { ORCHESTRATION_OUTCOME_TOOL_NAME, orchestrationScriptGateRefusal } from "../orchestration-script-outcome.js";
import { loadSkillTrustRefusal } from "../load-skill-trust-refusal.js";
import { toolAllowlistRefusal } from "../tool-allowlist-refusal.js";
import { safeTuiDetailText, safeTuiErrorDetail } from "./error-safety.js";
import { isGatewayInsufficientCreditsError } from "../gateway-billed-cost.js"; import { findChatHardBudgetExceededError } from "../hard-budget.js";

export const UNKNOWN_MODEL_TURN_HEADLINE = "Message failed: that model isn't available.";
export const SANDBOX_TURN_HEADLINE = "Message failed: the sandbox blocked this action.";
export const CONTEXT_LENGTH_TURN_HEADLINE = "Message stopped: the model context is full.";

// This template interpolates only the producer's digit-only repair count, never a provider detail.
export const VERIFICATION_EXHAUSTED_HEADLINE_RE = Object.freeze(
  /^Message stopped: an independent check rejected the final answer after (\d+) repair attempts?\.$/u,
);
export type VerificationExhaustedHeadline =
  `Message stopped: an independent check rejected the final answer after ${number} repair ${"attempt" | "attempts"}.`;
export function verificationExhaustedHeadline(retries: string): VerificationExhaustedHeadline {
  return `Message stopped: an independent check rejected the final answer after ${retries} repair ${retries === "1" ? "attempt" : "attempts"}.` as VerificationExhaustedHeadline;
}

const TUI_TURN_CODE = "TUI-TURN-001";

/** `AdversarialVerificationExhaustedError`'s own message (core adversarial-verify.ts), label stripped. */
const VERIFICATION_EXHAUSTED_RE =
  /^Adversarial verification rejected the final solution after (\d+) repair retr(?:y|ies):\s*(.*)$/su;

function causeText(error: unknown): string {
  const labelled = typeof error === "string" ? safeTuiDetailText(error) : safeTuiErrorDetail(error);
  // `safeTuiErrorDetail` labels every thrown value `${error.name}: ${message}` (`Error:`,
  // `UnknownError:`, or a class name like `AdversarialVerificationExhaustedError:`). Every one of
  // those is an internal implementation detail, not something an operator should read as the
  // headline, so strip any leading `<Identifier>Error:` label, not just the two literal ones.
  return labelled.replace(/^[A-Za-z_$][\w$]*Error:\s*/u, "");
}

export function isUnknownModelError(message: string): boolean {
  return /unknown model|model (?:'[^']*' )?not found|invalid model|no such model/iu.test(message);
}

export const OWN_FAULT_TURN_HEADLINE = "Message failed: Omega itself broke on it, not your model or your account.";
export const OWN_FAULT_TURN_FIX = "Fix: /retry sends the message again. If it comes back, type /bug to report it.";

/** What the engine says about a fault in the code. Its error classes alone prove nothing: a wrong setting and a bad key throw them too. */
const ENGINE_FAULT =
  /^(?:Cannot (?:read|set) properties of (?:undefined|null)|Cannot destructure|Cannot access .+ before initialization|Cannot convert undefined or null to object|Maximum call stack size exceeded|Invalid (?:string|array|typed array) length|Assignment to constant variable|Reduce of empty array|.+ is not (?:a function|a constructor|iterable|defined)\b)/u;

/** Whether the program broke, and nobody else said anything: a fault in the code, or the card builder's refusal. */
export function isOwnFault(error: unknown): boolean {
  if (error instanceof DecisionProjectionError) return true;
  // The record of what the message is sent with could not be made (tui-surface-binding.ts): nothing went to a model.
  if (error instanceof Error && error.message.startsWith("The local TUI could not seal")) return true;
  const isKind = [TypeError, RangeError, ReferenceError].some((kind) => error instanceof kind);
  if (!isKind) return false;
  const { cause, code, message } = error as Error & { readonly code?: unknown };
  return cause === undefined && code === undefined && regExpTest(ENGINE_FAULT, message);
}

/**
 * A key or header that no request can carry, such as a key copied with an ellipsis, a curly quote or a line break. `fetch`
 * refuses it before anything is sent. The text of that error can hold the whole key, so none of it is shown.
 */
function unsendableKeyLines(error: unknown): readonly string[] | undefined {
  if (!(error instanceof TypeError)) return undefined;
  const code = /^Cannot convert argument to a ByteString because the character at index \d+ has a value of (\d+)/u.exec(error.message)?.[1];
  if (code === undefined && !/ is an invalid header value\.?$/u.test(error.message)) return undefined;
  const sign = code === undefined ? "such as a line break" : `“${safeTuiDetailText(String.fromCodePoint(Number(code)))}”`;
  return [
    `Message failed: the key for this provider has a character that no key has: ${sign}.`,
    "Fix: copy the key again and enter it with /login. If you gave this provider headers of its own, look there too."
  ];
}

export function isSandboxError(message: string): boolean {
  return (
    /\bsandbox\b/iu.test(message)
    || /\bEPERM\b/u.test(message)
    || /operation not permitted/iu.test(message)
    || /denied by sandbox/iu.test(message)
    || /forbidden path/iu.test(message)
  );
}

function isContextLengthError(error: unknown, message: string): boolean {
  return error instanceof ModelRequestTooLargeError
    ? error.reason === "context_length"
    : /context_length_exceeded|maximum context length|prompt is too long|exceeds the context window|context window exceeded|model_context_window_exceeded/iu.test(message);
}

/**
 * Classified turn-failure copy: stable code, plain-words cause, one next step,
 * redacted details. Unclassified failures keep the line-mode decorator (auth,
 * quota, rate-limit, network) plus the TUI code.
 */
export function formatTuiTurnError(error: unknown, context: TurnErrorContext = {}): string {
  if (isGatewayInsufficientCreditsError(error)) {
    return [
      `Insufficient Future AGI Gateway credits (balance: $${error.balanceUsd.toFixed(4)}, required: $${error.requiredUsd.toFixed(4)}).`,
      `Top up: ${error.topUpUrl} — or type /credits to refresh, or /login to switch to BYOK.`,
      "[TUI-CREDITS-402]"
    ].join("\n");
  }
  const limit = spendLimitCopy(error); if (limit !== undefined) return limit; const cause = causeText(error);
  const diagnostic = providerTurnDiagnostic(error, `${withoutQuotedText(cause)} ${providerReason(error)}`);
  const addDiagnostic = (text: string): string => {
    if (diagnostic === undefined) return text;
    const detailsMarker = "\nDetails withheld.";
    if (text.includes(detailsMarker)) return text.replace(detailsMarker, `\n${diagnostic}${detailsMarker}`);
    const codeMarker = `\n[${TUI_TURN_CODE}]`;
    if (text.includes(codeMarker)) return text.replace(codeMarker, `\n${diagnostic}${codeMarker}`);
    return `${text}\n${diagnostic}`;
  };
  const exhausted = VERIFICATION_EXHAUSTED_RE.exec(cause);
  if (exhausted !== null) {
    // TUI-RR F14 — only a fail-closed posture (an isolated executed-spec verifier) still ends a turn
    // here; the interactive skeptic delivers with a caveat instead. Either way the edits and
    // commands that ran BEFORE the rejection are on disk, and "Message failed" read as "nothing
    // happened". Say what the check did, and where the changes are.
    const retries = exhausted[1] ?? "?";
    return [
      verificationExhaustedHeadline(retries),
      "Changes the agent made before that are still in place — /diff shows them, /undo reverts the last edit.",
      `details: ${exhausted[2]?.trim() || "no flaw was stated"}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (isContextLengthError(error, cause)) {
    return [
      CONTEXT_LENGTH_TURN_HEADLINE,
      "Next: type /compact to fold older turns; if that cannot run, use /rewind or /new to continue with less context.",
      `details: ${cause}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (isUnknownModelError(cause)) {
    return `${addDiagnostic([
      UNKNOWN_MODEL_TURN_HEADLINE,
      "Fix: type /model to pick one, or run `omega models` to see the catalog.",
      `details: ${cause}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n"))}`;
  }
  if (isSandboxError(cause)) {
    return `${addDiagnostic([
      SANDBOX_TURN_HEADLINE,
      "Fix: type /sandbox to see what's allowed, or /mode to change what Omega may do.",
      `details: ${cause}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n"))}`;
  }
  const tls = tlsVerificationProblem(error);
  if (tls !== undefined) {
    return formatTlsSetupCard("turn", TUI_TURN_CODE, tls);
  }
  const notRunning = localServerNotRunning(error);
  if (notRunning !== undefined) {
    return [
      CLASSIFIED_TURN_FAILURE_HEADLINES.network,
      `Fix: ${notRunning.what}. ${notRunning.start}, then resend.`,
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  const unsendable = unsendableKeyLines(error);
  if (unsendable !== undefined) return [...unsendable, `[${TUI_TURN_CODE}]`].join("\n");
  const known = decorateTurnError(`${withoutQuotedText(cause)} ${providerReason(error)}`, providerUsageStatusFromError(error), cause, context);
  if (known.startsWith("Message failed.\n") && isOwnFault(error)) return `${OWN_FAULT_TURN_HEADLINE}\n${OWN_FAULT_TURN_FIX}\n[${TUI_TURN_CODE}]`;
  return `${addDiagnostic(known)}\n[${TUI_TURN_CODE}]`; // the reason can stand late in a long reply
}

const TUI_CRASH_CODE = "TUI-CRASH-001";

/**
 * Operator-facing copy for a RENDER crash — Ink rejects `waitUntilExit()` when a component throws.
 * The old entry answered that with `finally { exitProcess(0) }`: the UI vanished and the shell saw
 * success. This copy is what stderr (and the crash boundary's card) shows instead: what happened,
 * the redacted one-line cause, and one next step. The same text backs the boundary card and the
 * unhandledRejection log so the three surfaces can never drift apart. `wayBack` is the sentence that says how to go on with
 * this chat; an empty one leaves it to a line that comes below.
 */
export function formatTuiRenderCrash(error: unknown, wayBack?: string): string {
  return [
    "The chat had to close. This was a fault in Omega, not something you did.",
    `${wayBack === undefined ? "omega -c goes on with this chat. " : ""}If it happens again, type /bug in the chat to tell us.`,
    `details: ${causeText(error)}`,
    `[${TUI_CRASH_CODE}]`,
    ...(wayBack ? [wayBack] : []), // last, so that its command is easy to copy
  ].join("\n");
}

const TUI_STARTUP_EXCEPTION_CODE = "TUI-STARTUP-002";

/**
 * X-6 (c) — A STARTUP FAILURE MUST SAY WHAT HAPPENED AND WHAT TO DO.
 *
 * `resolveChatStartupRuntime` failures are classified above, but everything else thrown while the
 * session is being built (session store, MCP bridge, workspace, tool runtime, background runtime)
 * fell through to `safeTuiError`'s one-size tail — "Check the connection and configuration, then
 * retry." — which names neither the failure nor an action. On a first run that is the difference
 * between a fixable problem and a dead terminal.
 *
 * Each branch states the cause in plain words and gives ONE next step that exists in this product.
 * The unclassified branch is deliberately honest: it says the cause was not recognised and points at
 * `/debug` (this session's redacted failures) rather than inventing a diagnosis.
 */
export function formatTuiStartupException(error: unknown): string {
  const cause = causeText(error);
  const line = (headline: string, fix: string): string =>
    [headline, fix, `details: ${cause}`, `[${TUI_STARTUP_EXCEPTION_CODE}]`].join("\n");

  if (isUnknownModelError(cause) || isUnknownModelResolutionMessage(cause)) {
    return line("Startup failed: that model isn't available.", UNKNOWN_MODEL_FIX);
  }
  const [, twice] = /Tool already registered: ([\w.-]+)/u.exec(cause) ?? [];
  if (twice !== undefined) {
    return line(
      `The chat did not start: two of its tools have the same name, ${twice}.`,
      "Fix: omega mcp list shows your MCP servers. Remove one of the two that bring this tool, or add it under another name, and start omega again.",
    );
  }
  if (isStartupPermissionError(cause)) {
    return line(
      "Startup failed: the OS refused access to a file this session needs.",
      "Fix: check the permissions on this folder and on ~/.omega, then start omega again.",
    );
  }
  if (isStartupDiskFullError(cause)) {
    return line(
      "Startup failed: there is no free disk space left to write the session store.",
      "Fix: free some disk space, then start omega again.",
    );
  }
  if (isStartupMissingModuleError(error, cause)) {
    return [
      `Startup failed: omega could not load required file ${startupMissingModuleBasename(cause)}.`,
      "Fix: run `omega update` to replace the installed files, or reinstall omega, then start again.",
      `[${TUI_STARTUP_EXCEPTION_CODE}]`,
    ].join("\n");
  }
  if (isStartupMissingPathError(cause)) {
    return line(
      "Startup failed: a file or folder this session needs is missing.",
      "Fix: run omega from a folder that exists, or run `omega setup` to rebuild the missing configuration.",
    );
  }
  if (isStartupPortInUseError(cause)) {
    return line(
      "Startup failed: a local port this session needs is already taken by another process.",
      "Fix: close the other omega process (or free the port) and start omega again.",
    );
  }
  if (isStartupConfigParseError(cause)) {
    return line(
      "Startup failed: the omega configuration could not be read.",
      "Fix: check ~/.omega/config.json for a syntax error, or run `omega setup` to rewrite it.",
    );
  }
  if (isStartupEndpointSelectionError(cause)) {
    return line(
      "Startup failed: no endpoint is selected for the requested provider.",
      "Fix: set OMEGA_MODEL_BASE_URL (with OMEGA_MODEL and OMEGA_MODEL_API_KEY), or choose another backend.",
    );
  }
  if (isStartupCredentialError(cause)) {
    return line(
      "Startup failed: no usable credential for the selected provider.",
      "Fix: run `omega auth login` (or start omega and type /login) to connect a provider.",
    );
  }
  const tls = tlsVerificationProblem(error);
  if (tls !== undefined) {
    return formatTlsSetupCard("startup", TUI_STARTUP_EXCEPTION_CODE, tls);
  }
  if (isNetworkError(cause)) {
    return line(
      "Startup failed: couldn't reach the network while preparing the session.",
      "Fix: check your internet connection, then start omega again.",
    );
  }
  if (isSandboxError(cause)) {
    return line(
      "Startup failed: the sandbox blocked part of the session setup.",
      "Fix: start omega from a folder you own, or relaunch with a workspace you can write to.",
    );
  }
  return line(
    "Startup failed while preparing this session, and the cause is not one omega recognises.",
    "Fix: start omega again; if it repeats, type /debug for this session's redacted failures and /bug to report it.",
  );
}

/** OS refused access (EACCES/EPERM outside a sandbox denial). */
function isStartupPermissionError(message: string): boolean {
  return /\bEACCES\b/u.test(message) || /permission denied/iu.test(message);
}

function isStartupDiskFullError(message: string): boolean {
  return /\bENOSPC\b/u.test(message) || /no space left on device/iu.test(message);
}

function isStartupMissingModuleError(error: unknown, message: string): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { readonly code?: unknown }).code : undefined;
  return code === "ERR_MODULE_NOT_FOUND" || /\bERR_MODULE_NOT_FOUND\b/u.test(message) || /Cannot find (?:module|package)/iu.test(message);
}

function startupMissingModuleBasename(message: string): string {
  const token = /Cannot find (?:module|package)\s+['"]?([^'"\s]+)/iu.exec(message)?.[1];
  const basename = token?.split(/[\\/]/u).at(-1)?.split(/[?#]/u)[0];
  return basename !== undefined && /^[A-Za-z0-9._-]{1,128}$/u.test(basename) ? basename : "required chunk";
}

function isStartupMissingPathError(message: string): boolean {
  return /\bENOENT\b/u.test(message) || /no such file or directory/iu.test(message);
}

function isStartupPortInUseError(message: string): boolean {
  return /\bEADDRINUSE\b/u.test(message) || /address already in use/iu.test(message);
}

/** A malformed config/state file: JSON.parse failures and explicit config-read errors. */
function isStartupConfigParseError(message: string): boolean {
  return (
    /unexpected token .* in json/iu.test(message)
    || /is not valid json/iu.test(message)
    || /unexpected end of json input/iu.test(message)
    || /(?:failed|unable) to (?:parse|read) .*config/iu.test(message)
  );
}

/** A selected gateway/provider route cannot run until it has an endpoint. */
function isStartupEndpointSelectionError(message: string): boolean {
  return /gateway backend needs .* endpoint/iu.test(message)
    || /(?:no|missing|unset) (?:selected |configured )?endpoint/iu.test(message)
    || /endpoint (?:is )?(?:missing|required|not configured)/iu.test(message);
}

/** No credential at all for the chosen vendor (distinct from a rejected one — nothing to reject). */
function isStartupCredentialError(message: string): boolean {
  return (
    /no (?:api )?(?:key|credential|token)/iu.test(message)
    || /missing (?:api )?(?:key|credential|token)/iu.test(message)
    || /credential not found/iu.test(message)
    || /not (?:signed|logged) in/iu.test(message)
    || /setup required/iu.test(message)
  );
}

/** An operator decline, as `approval-gate.ts` writes it on a `ToolResult.error`. */
const DECLINED_RE = /^Declined:\s/u;

/** Arguments the runtime refused before the tool ran (core runtime.ts, tool-input-validation-error.ts). */
const INVALID_INPUT_RE = /^Invalid input for [^\s:]+[:.]/u;

/** A tool the RUNTIME chose not to run — budget exhausted, or a final-response turn. */
const SKIPPED_RE = /^Tool call skipped:\s/u;

/**
 * A sandbox POLICY refusal, exactly as `core/sandbox.ts` throws it. Deliberately an enumeration of
 * the policy families rather than this module's broad {@link isSandboxError}: that predicate also
 * matches a bare `EPERM` from the OS, and labelling a real permission failure "the sandbox blocked
 * it" would send the operator to `/sandbox` for a problem `/sandbox` cannot fix. The sandbox's other
 * messages — `Sandbox byte-read maxBytes must be…`, `Sandbox destination already exists…`,
 * `Sandbox copy source is a directory…` — are genuine failures and keep the failure card.
 */
const SANDBOX_DENIED_RE = /^Sandbox (?:anti-leak policy\b|path escapes root\b|command is (?:denied by policy|refused)\b|command is not in commandAllowlist\b|command-approval\b)/u;

/** A sandbox rule that kept a READ outside the folder: the only refusal a granted read directory can change. */
const SANDBOX_READ_OUTSIDE_RE = /^Sandbox path escapes root\b/u;
const WRITING_OR_COMMAND_TOOL_RE = /write|edit|patch|delete|move|copy|shell|exec|bash/iu;

const TUI_TOOL_DECLINED_CODE = "TUI-TOOL-002";
const TUI_TOOL_DECLINED_WRITE_CODE = "TUI-TOOL-005";
const TUI_TOOL_SKIPPED_CODE = "TUI-TOOL-003";
const TUI_TOOL_SANDBOX_CODE = "TUI-TOOL-004";
const TUI_TOOL_NO_ANSWER_CODE = "TUI-TOOL-006";
const TUI_TOOL_PLAN_MODE_CODE = "TUI-TOOL-007";
const TUI_TOOL_TRUST_WITHHELD_CODE = "TUI-TOOL-008";
const TUI_TOOL_NOT_IN_SESSION_CODE = "TUI-TOOL-009";
const TUI_TOOL_INVALID_INPUT_CODE = "TUI-TOOL-010";

/**
 * The choice that allows a declined tool the next time its card shows. Every card offers once; session only
 * where the gate can honour it (not in a reduced folder, not for a destructive tool), so the copy names once.
 */
function declinedAllowChoice(toolName: string): string {
  return toolName === ORCHESTRATION_OUTCOME_TOOL_NAME ? "choose once (the script card offers once or deny)" : "choose yes";
}

/**
 * GATE-CT-009 — A TOOL THAT DID NOT RUN IS NOT A TOOL THAT FAILED.
 *
 * Both of these arrived as a `ToolResult.error` and so were rendered by the generic failure card:
 * "Tool run_task_tree couldn't complete. [TUI-TOOL-001] … Check the connection and configuration,
 * then retry." Nothing was broken in either case. The operator declined the request, or the runtime
 * declined to spend a tool call — and telling someone who just pressed Esc to check their connection
 * is the same one-size tail this module's docstring already rejects for auth, unknown models and
 * sandbox denials.
 *
 * GATE-CT-016 added the third producer: a sandbox POLICY refusal. Same principle, different rule —
 * the sandbox stopped it on purpose, and the next step is `/sandbox`, not the connection.
 *
 * Returns undefined for a real failure, which keeps that path byte-identical.
 */
export function formatTuiToolNotRun(toolName: string, error: string, content?: unknown, runtimeToolDenied = false, nos?: NosOfPerson): string | undefined {
  const detail = safeTuiDetailText(withoutScriptDeniedNextStep(withoutWordsForTheModel(error)));
  // GATE-CT-018 — a change of a file that did not happen EARLIER IN THIS TURN holds back another call now
  // (declined-write-ledger.ts). The person was not asked about THIS call, and it may have been a rule and no
  // person that refused the change (no-of-person.ts). It binds the rest of the turn; their next message lifts it.
  if (error.startsWith(DECLINED_WRITE_REFUSAL_PREFIX)) {
    const { why, what, it } = refusedChange(error, nos);
    return [
      `Not run: ${why}. [${TUI_TOOL_DECLINED_WRITE_CODE}]`,
      `${what}\nThis step could change ${it} too, so Omega left it out without asking.`,
      "If you want it after all, say so in your next message."
    ].join("\n");
  }
  // Honest decline copy — the gate now says WHY a card came back "no" (approval-decline-copy.ts), and
  // the card says it back: the operator's own deny, or no answer at all (a stopped turn, an unattended
  // timeout). A card that did not say keeps the neutral sentence.
  if (DECLINED_RE.test(error) && error.includes(APPROVAL_NO_ANSWER_MARK)) {
    return [
      `Tool ${toolName} did not run — its approval card got no answer (the turn was stopped, or the card timed out). [${TUI_TOOL_NO_ANSWER_CODE}]`,
      detail,
      "Nobody declined it and nothing was changed. Ask again when you can answer the prompt."
    ].join("\n");
  }
  // Sweep flow f0021 — plan mode refusing a tool is the posture doing its job. It rendered as
  // "Tool shell couldn't complete. [TUI-TOOL-001] plan mode (read-only)… Check the connection and
  // configuration, then retry." The next step that is true is leaving plan mode.
  if (error.startsWith(PLAN_MODE_REFUSAL_PREFIX)) {
    return [
      `Tool ${toolName} was not run — plan mode is read-only, so Omega proposes changes instead of making them. [${TUI_TOOL_PLAN_MODE_CODE}]`,
      "Nothing failed and nothing was changed. Press Shift+Tab or type /mode default to let Omega act (it will ask first)."
    ].join("\n");
  }
  // S6 — `load_skill` refused a project skill because this directory runs reduced. The tool did what directory
  // trust asks of it; the step that helps is trusting the folder. Its code, cause and next are line mode's (load-skill-trust-refusal.ts).
  const trustRefusal = loadSkillTrustRefusal(toolName, error, "tui"); if (trustRefusal !== undefined) {
    return [
      `Tool ${toolName} did not load that skill [${trustRefusal.code}] [${TUI_TOOL_TRUST_WITHHELD_CODE}]`, trustRefusal.cause,
      detail,
      `Nothing failed and no skill text was read. Next: ${trustRefusal.next}`
    ].join("\n");
  }
  // A tool that is not in this session's tool list (the runtime's allowlist): nothing failed and no connection is
  // involved, so the card names why the tool is not offered and the command that helps, with no connection tail.
  const notInSession = runtimeToolDenied ? toolAllowlistRefusal(toolName, error) : undefined; if (notInSession !== undefined) {
    return [
      `Tool ${toolName} was not run [${notInSession.code}] [${TUI_TOOL_NOT_IN_SESSION_CODE}]`, notInSession.cause,
      `Next: ${notInSession.next}`
    ].join("\n");
  }
  const changed = changedSinceRead(error); if (changed !== undefined) return `Not run: ${safeTuiDetailText(changed)} has changed since Omega read it\nNothing is lost: Omega reads it again and makes its change on the new text.`;
  // An answer of the person for the whole message left a page out, or a rule about a helper's address (web-yes.ts).
  const leftOut = /^(?:web|browser)_/u.test(toolName) ? /^Omega did not run it: (.+?)\.?$/su.exec(error)?.[1] : undefined;
  if (leftOut !== undefined) {
    const why = ["you said no", "you did not allow"].find((words) => leftOut.startsWith(words));
    return [`Not run: ${why === undefined ? "not allowed here" : why === "you said no" ? why : "you did not allow it"}`, `Nothing was opened: ${safeTuiDetailText(leftOut)}.`].join("\n");
  }
  if (error === ALREADY_UNDONE) return "Not run: already undone\nOmega had taken this change back in the same message. To have it again, say so.";
  // The person said no to this before, so nobody was asked: the rest of the reason is for the model.
  const saidNoTo = /^Declined: the person said no to (.+?) before, so it was not asked again and did not run\./su.exec(error)?.[1];
  if (saidNoTo !== undefined) {
    const what = safeTuiDetailText(saidNoTo);
    return [
      `Not run: you said no to ${what}. [${TUI_TOOL_DECLINED_CODE}]`,
      `Omega did not ask again. If you want it after all, write it in your next message: ${what}`
    ].join("\n");
  }
  const isFileTool = /^(?:file_write|edit_file|file_delete|file_move)$/u.test(toolName), protectedFile = isFileTool ? protectedFileSentence(error) : undefined;
  if (protectedFile !== undefined) return [`Tool ${toolName} was not run. [${TUI_TOOL_SANDBOX_CODE}]`, protectedFile].join("\n");
  if (isFileTool ? outsideFolderSentence(error) !== undefined || isTooLongToShow(error) : error === TOO_MANY_WORDS || wordsOfNotRead(error) !== undefined || error === CANNOT_END_OTHERS || regExpTest(COMMAND_KEPT_INSIDE, error))
    return [`Tool ${toolName} was not run. [${TUI_TOOL_SANDBOX_CODE}]`, safeTuiDetailText(error, Number.POSITIVE_INFINITY)].join("\n");
  if (DECLINED_RE.test(error)) {
    if (toolName !== ORCHESTRATION_OUTCOME_TOOL_NAME && error.includes(APPROVAL_CHOSE_DENY_MARK)) return ownNoCard(error);
    const byRule = refusedByRule(error); if (byRule !== undefined) return byRule;
    const headline = error.includes(APPROVAL_CHOSE_DENY_MARK)
      ? `Tool ${toolName} was declined — you chose deny on its approval card. [${TUI_TOOL_DECLINED_CODE}]`
      : `Tool ${toolName} was declined — it asked for your confirmation and did not get it. [${TUI_TOOL_DECLINED_CODE}]`;
    return [
      headline,
      detail,
      `It did not run and nothing was changed. Ask again to bring the prompt back, then ${declinedAllowChoice(toolName)} to allow it.`
    ].join("\n");
  }
  if (regExpTest(INVALID_INPUT_RE, error)) {
    return [
      `Tool ${toolName} did not run — the model sent arguments it could not accept. [${TUI_TOOL_INVALID_INPUT_CODE}]`,
      detail,
      "Nothing failed and nothing was changed. The model sees this error and can resend the call; ask again if it gives up."
    ].join("\n");
  }
  if (SKIPPED_RE.test(error)) {
    return [
      `Tool ${toolName} was not run — this turn had no tool call left to spend. [${TUI_TOOL_SKIPPED_CODE}]`,
      detail,
      "Nothing failed and nothing was changed. Ask again if the tool still needs to run."
    ].join("\n");
  }
  // This computer cannot hold a limit that was asked for, so it refuses every command: what asks for it, and what to set.
  const limit = limitNotHeld(error);
  if (limit !== undefined) {
    return [`Tool ${toolName} did not run: ${LIMIT_NOT_HELD[limit]}. [${TUI_TOOL_SANDBOX_CODE}]`, ...wayOutOfLimit(limit)].join("\n");
  }
  // GATE-CT-016 — the THIRD producer of a tool that did not run: the sandbox refused it by policy.
  // This module's own docstring already names sandbox denials as a case the one-size tail is wrong
  // for, and `formatTuiTurnError` classifies them for the TURN card, but the per-TOOL card kept
  // sending an operator whose agent had just reached outside the workspace to "check the connection
  // and configuration". Nothing was wrong with the connection; a rule did exactly what it exists to
  // do, and the two commands that can change that rule are the ones worth naming.
  if (/^Sandbox anti-leak policy.* \(the command ran\b/u.test(error)) return [`Tool ${toolName} ran, and a protected path changed while it ran. [${TUI_TOOL_SANDBOX_CODE}]`, detail, "What it printed is not shown here. Look at what it did before you run it again."].join("\n"); if (SANDBOX_DENIED_RE.test(error)) { const refusedGit = refusedGitSentence(error); if (refusedGit !== undefined) return [`Tool ${toolName} did not run. [${TUI_TOOL_SANDBOX_CODE}]`, safeTuiDetailText(refusedGit, Number.POSITIVE_INFINITY)].join("\n");
    if (refusesOwnFolder(error)) return [`Tool ${toolName} did not run: it names Omega's own folder, which is protected. [${TUI_TOOL_SANDBOX_CODE}]`, detail].join("\n");
    const readGrantHelps = SANDBOX_READ_OUTSIDE_RE.test(error) && !WRITING_OR_COMMAND_TOOL_RE.test(toolName);
    // Only the approval gate's own pre-prompt refusal may say "you were not asked": a path the sandbox
    // refuses at run time (outside the workspace) can follow an approved card.
    const beforePrompt = error.includes(SANDBOX_REFUSED_BEFORE_PROMPT);
    const outsideWorkspace = regExpTest(SANDBOX_READ_OUTSIDE_RE, error);
    return [
      beforePrompt
        ? `Tool ${toolName} was blocked by the sandbox — a policy rule refused it before any approval prompt, so you were not asked and it did not run. [${TUI_TOOL_SANDBOX_CODE}]`
        : outsideWorkspace
          ? `Tool ${toolName} was blocked by the sandbox — the path is outside this workspace, so it did not run. [${TUI_TOOL_SANDBOX_CODE}]`
          : `Tool ${toolName} was blocked by the sandbox, so it did not run. [${TUI_TOOL_SANDBOX_CODE}]`,
      detail,
      `Nothing failed and nothing was changed. Type /sandbox to see what this session may read, write and run${readGrantHelps ? ", or /sandbox-add-read-dir <path> to grant a directory it may read" : ""}.`
    ].join("\n");
  }
  // the approval gate refused an orchestration script before or instead of its card (script_too_large,
  // run_not_found, …). The connection is fine; the gate's own code and whole reason carry what happened and the next
  // step, so the reason is redacted but not cut.
  const scriptRefusal = orchestrationScriptGateRefusal(toolName, content);
  if (scriptRefusal !== undefined) {
    return [
      `Tool ${toolName} was refused and did not run. [${scriptRefusal.code}]`,
      safeTuiDetailText(scriptRefusal.message, Number.POSITIVE_INFINITY)
    ].join("\n");
  }
  return runtimeNotRunTurnCard(error);
}

/**
 * What a provider's reply says about the failure, from anywhere in it: its codes, the names of the quotas Google counts,
 * and its own sentence. Nothing else, because the rest can be the model's or the person's own words. Only for choosing
 * the copy; it is not masked.
 */
function providerReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const status = regExpExec(/\d{3}\s*[{[]/u, text);
  if (status === null) return "";
  const start = status.index + status[0].length - 1;
  const body = text.slice(start, text.lastIndexOf(text[start] === "{" ? "}" : "]") + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "";
  }
  const outer: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
  const field = (value: unknown, key: string): unknown => (value === null || value === undefined ? undefined : ownField(value, key));
  const codes = [outer, field(outer, "error")].flatMap((part) => ["code", "type", "status"].map((key) => field(part, key)));
  const quotas = regExpMatchAll(body, /"quotaId"\s*:\s*"([^"]*)"/gu).map((match) => match[1]);
  return withoutQuotedText([...codes, ...quotas, vendorReplyMessage(parsed)].filter((part) => typeof part === "string" || typeof part === "number").join(" "));
}

// Last, so the documented line numbers above stay right.
import { vendorReplyMessage } from "../../model-network-error.js";
import { ownField, regExpExec, regExpMatchAll, regExpTest } from "../../own-fields.js"; import { isTooLongToShow } from "../approval-edit-preview.js"; import { TOO_MANY_WORDS } from "../line-of-shell.js"; import { wordsOfNotRead } from "../rule-not-read.js"; import { CANNOT_END_OTHERS, COMMAND_KEPT_INSIDE, outsideFolderSentence, outsideFolderWords, protectedFileSentence, refusedGitSentence, refusesOwnFolder } from "../own-folder-refusal.js"; import { andThen, goOnCommand } from "../go-on-command.js";

/** A promise that failed with nobody waiting for it (installTuiUnhandledRejectionHandler): the chat stays open. */
export function formatTuiBackgroundError(error: unknown): string {
  const goOn = goOnCommand(); return [
    "An internal error happened in the background. The chat goes on.",
    `If something no longer works, type /exit and open the chat again with: ${goOn.command}.${andThen(goOn.note)} If it repeats, type /bug to report it.`,
    `details: ${causeText(error)}`,
    `[${TUI_CRASH_CODE}]`
  ].join("\n");
}

/**
 * Why a call did not run, in a few words for the person; undefined when it ran. Reads the first line of every card of
 * {@link formatTuiToolNotRun} and the notes for calls that never started, so that no other file compares these sentences.
 */
export function whyToolDidNotRun(card: string): string | undefined {
  // The code of the card stays on the card, for a report.
  const first = (card.split("\n", 1)[0] ?? "").replace(/ ?\[TUI-[A-Z]+-\d{3}\]$/u, "");
  const note = /^Not run: (.+?)(?:, so the reply was sent again)?\.?$/u.exec(first)?.[1];
  // What it was stands in the row already.
  if (note !== undefined) return note.startsWith("you said no to ") ? "you said no before" : note;
  if (card.startsWith("Tool was not executed because the provider failed")) return "the model did not answer";
  if (!/^Tool \S+ (?:was declined|was refused|was not run|was blocked|did not run|did not load)\b/u.test(card)) return undefined;
  if (first.includes("you chose deny")) return "you said no";
  for (const words of Object.values(LIMIT_NOT_HELD)) if (card.includes(words)) return words;
  return card.includes("got no answer") ? "nobody answered" : outsideFolderWords(card) ?? (isTooLongToShow(card) ? "too long to show for a yes" : "not allowed here");
}

/** A call that had started when the work was stopped or ended, or one that waited for its turn then. */
export function isToolCutOffCard(card: string): boolean {
  return /^Tool (?:was interrupted before it produced|did not produce) a result\b/u.test(card);
}

export const SPEND_LIMIT_TURN_HEADLINE = "Message stopped: the cost limit of this chat is reached.";
export const UNCOUNTED_SPEND_TURN_HEADLINE = "Message stopped: the cost limit of this chat cannot count this model.";

/** A stop at `--max-budget-usd`: how much is used, and how the chat goes on. Another model or a retry would be stopped as well. */
function spendLimitCopy(error: unknown): string | undefined {
  const stop = findChatHardBudgetExceededError(error);
  if (stop === undefined) return undefined;
  const text = safeTuiDetailText(stop.message, 4_000);
  const reached = /^Cost limit reached \((.+? used)\)(.*)$/su.exec(text);
  return [
    ...(reached === null ? [UNCOUNTED_SPEND_TURN_HEADLINE, text] : [SPEND_LIMIT_TURN_HEADLINE, `${reached[1]}${reached[2]}`]),
    `[${TUI_TURN_CODE}]`
  ].join("\n");
}

import { LIMIT_NOT_HELD, limitNotHeld, wayOutOfLimit } from "../sandbox-policy.js";
import { ALREADY_UNDONE } from "../undo-once.js"; import { changedSinceRead } from "../look-again-words.js";

/** The change behind a call that was left out, as declined-write-ledger.ts names it: why in a row, and what happened and to what on the card. */
function refusedChange(error: string, nos?: NosOfPerson): { readonly why: string; readonly what: string; readonly it: string } {
  const named = /^.*? declined a write to (.+?)(?:, so this |$)/su.exec(error)?.[1];
  const said = named === undefined ? [] : (nos?.behind(named) ?? []);
  const files = said.filter(({ isCommand }) => !isCommand).map((no) => safeTuiDetailText(no.files));
  if (files.length > 0)
    return { why: `${YOUR_NO}${shortList(files)}`, what: `You said no to ${files.length === 1 ? "a change" : "changes"} of ${inWords(files)}.`, it: files.length === 1 ? "it" : "them" };
  const whole = named === undefined ? "a file" : safeTuiDetailText(named);
  // Several files, or a patch that nobody read: the card has the rest.
  const isOne = !/, | and \d+ more$|^files of this folder$|^a file$/u.test(whole), it = isOne || named === undefined ? "it" : "them";
  if (said.length > 0) return { why: `${YOUR_NO}an earlier command`, what: `You said no to a command that could change ${whole}.`, it };
  return { why: `because ${isOne ? `changing ${nameInRow(whole)}` : "an earlier change"}${NOT_ALLOWED}`, what: `A change of ${whole} was not allowed.`, it };
}

const YOUR_NO = "because of your no to ";
const NOT_ALLOWED = " was not allowed";
/** The same reason where a row has no room for the name of the file. */
export function shorterReason(why: string): string | undefined {
  if (why.startsWith(YOUR_NO)) return YOUR_NO.slice(0, -" to ".length);
  return why.startsWith("because ") && why.endsWith(NOT_ALLOWED) ? "not allowed" : undefined;
}

const nameInRow = (file: string): string => shortened(path.basename(file) || file);

/** `cart.js`, `cart.js and tax.js`, `cart.js and 3 more`. */
function shortList(files: readonly string[]): string {
  const names = files.map(nameInRow);
  const [first = "", second] = names;
  if (second === undefined) return first;
  return names.length === 2 && first !== second && first.length + second.length <= 32 ? `${first} and ${second}` : `${first} and ${names.length - 1} more`;
}

const inWords = (all: readonly string[], names = all.length > 4 ? [...all.slice(0, 3), `${all.length - 3} more`] : all): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`);

/** The person's own no. What they wrote on the card in place of a yes stands there as they wrote it. */
function ownNoCard(error: string): string {
  const words = / In place of a yes they wrote: ("(?:[^"\\]|\\.)*")/su.exec(error)?.[1];
  return [
    `Not run: you said no. [${TUI_TOOL_DECLINED_CODE}]`,
    ...(words === undefined ? [] : [`You wrote: ${safeTuiDetailText(words)}`]),
    "Nothing was changed.",
    "If you want it after all, say so in your next message."
  ].join("\n");
}

/** A rule refused the change, so nobody was asked, and to ask again would bring no question either. */
function refusedByRule(error: string): string | undefined {
  const rule = /^Declined: (Blocked by (?:permission profile|managed settings)\b.*)$/su.exec(withoutWordsForTheModel(error))?.[1];
  return rule === undefined ? undefined : [`Not run: not allowed here. [${TUI_TOOL_DECLINED_CODE}]`, safeTuiDetailText(rule), "Nothing was changed, and you were not asked."].join("\n");
}

/**
 * Whether Omega itself held a step back, for the reason {@link whyToolDidNotRun} gives: `for now` when it does it again on the new text of the
 * file, `for good` when nothing is missing without it. Nobody said no to it, and no rule did.
 */
export function heldBackByOmega(why: string): "for now" | "for good" | undefined {
  if (why.endsWith(" has changed since Omega read it")) return "for now";
  return /^(?:already undone|the model did not answer|the connection dropped before the reply finished|the reply did not match the required format)$/u.test(why) ? "for good" : undefined;
}

const shortened = (name: string): string => (name.length > 40 ? `${name.slice(0, 39)}…` : name);

/** Behind the reason of a no stands what the model may not try in its place (declined-write-ledger.ts): that is not for the person. */
function withoutWordsForTheModel(error: string): string {
  const change = changeThatDidNotHappen(error);
  return change === undefined ? error : error.slice(0, change.at);
}

import path from "node:path";
import { changeThatDidNotHappen, type NosOfPerson } from "./no-of-person.js";

/** What to do about a command that this computer refuses, or that the person said no to before, as its card says it; empty for any other card. */
export function wayOutOnCard(card: string): readonly string[] {
  const [first = "", ...rest] = card.split("\n");
  return first.startsWith("Not run: you said no to ") || Object.values(LIMIT_NOT_HELD).some((words) => first.includes(words)) ? rest : [];
}

/** A tool call the runtime held back because the model hit its output limit or declined the turn (core/runtime-not-run-tool-turn.ts). */
function runtimeNotRunTurnCard(error: string): string | undefined {
  if (error.startsWith("not run: the provider stopped this turn at its output limit (")) {
    return [
      "Not run: the model hit its output limit before finishing this tool call.",
      "The model hit its output limit before finishing this tool call.",
      "Nothing ran and nothing was changed; Omega will ask the model to retry in smaller steps."
    ].join("\n");
  }
  if (error === "not run: the provider declined this turn") {
    return [
      "Not run: the model declined this turn.",
      "Nothing ran and nothing was changed."
    ].join("\n");
  }
  const collision = regExpExec(/^Cannot (?:run mutating shell command touching|modify|edit) ([^:\n]+): a running agent team \(([^)\n]+)\) is currently writing /u, error);
  if (collision !== null) {
    const [, target = "", owner = ""] = collision;
    return [
      `Not run: a running agent team (${safeTuiDetailText(owner)}) is writing ${safeTuiDetailText(target)}.`,
      safeTuiDetailText(error, Number.POSITIVE_INFINITY)
    ].join("\n");
  }
  return undefined;
}
