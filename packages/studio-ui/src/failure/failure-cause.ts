// Why a step failed, in words that lead to the fix (STUDIO-10X §6.9): one concern, pure. The error the run recorded is
// shown as it was written, with one exception: a provider that refused a request answers with its own
// response body (JSON, a grant error), which goes to Raw events and the run record, never the calm card or the map; the
// card says the sentence inside it, and for refused credentials who refused (the model's provider) and why. Missing credentials
// are Studio's own sentence, which names the variables to set, so it is shown as written. This adds the cause the text
// names, and what to do next. A cause is
// named only when the text says it (a key refused, no credit, a text too long, a model nobody knows, a busy provider, a
// rate limit, a timeout, code that no longer loads); anything else
// is the step's own error with "Retry this step". Nothing here guesses a cause the text does not state: a model's key
// and a provider's rate limit are named only for a step that calls a model (never a tool, whose own words, "permission
// denied" on a file or "no order A-403", are about something else), and only from a provider's own phrasing (a status
// code beside its word, "API key", "credentials"), never from a bare number or word that a step's data can contain.
// The model a step calls is the one its error names, else the one its graph node declares (`config.model`).

export type FailureCauseKind = "credentials" | "no-credit" | "too-long" | "unknown-model" | "overloaded" | "rate-limit" | "timeout" | "code" | "tool" | "step" | "denied-tool" | "unknown-outcome";

export interface FailureCause {
  readonly kind: FailureCauseKind;
  /** One line above the error: what happened, in plain words (absent when the error says it best on its own). */
  readonly headline: string | undefined;
  /** What to do next, said under the actions (absent when Retry this step is all there is). */
  readonly next: string | undefined;
  /** Seconds the provider asked to wait before trying again, when it said. */
  readonly waitSeconds: number | undefined;
  /** For `credentials`: none were found (`missing`), or the provider refused the ones found (`refused`). */
  readonly credentials?: "missing" | "refused";
  /** The model the step calls, when the error or its node names one. */
  readonly model?: string;
}

// A status code counts only beside its own word or a status label ("401 Unauthorized", "status 403", "HTTP 429",
// `"code": 403`): "Order 401 was not found" and "429 USD" name no status.
const STATUS = (codes: string, words: string) => `(?:\\b(?:${codes})\\s+(?:${words})\\b|\\b(?:status|http|code|error)["']?\\s*[:=]?\\s*["']?(?:${codes})\\b)`;
const CREDENTIALS = new RegExp([
  "needs? (?:google |model )?credentials", "credentials (?:are|is) (?:required|missing|not set)", "credentials file is not readable",
  "refused the credentials", "no api key", "api key (?:is )?(?:missing|invalid|not valid|not set|expired)", "(?:invalid|incorrect) api key",
  "invalid_grant", "\\bunauthenticated\\b", "permission_denied", "authentication_error", STATUS("401|403", "unauthori[sz]ed|forbidden")
].join("|"), "i");
// Core's sentence for a key that the provider turned down (model-spec-hints.ts refusedKeyMessage). It names the provider, its
// reason and the variable to set, so the card shows it as written.
const REFUSED_KEY = /refused the key \((?:401|403)\b/i;
// Studio's own sentence when no credential was found: it names the variables to set, so the card shows it as written.
const MISSING = /needs? (?:google |\w+ )?credentials|none were found|credentials (?:are|is) (?:required|missing|not set)|no api key|api key (?:is )?(?:missing|not set)|credentials file is not readable/i;
const RATE = new RegExp([
  "rate.?limit", "resource.?exhausted", "quota exceeded", "too many requests", STATUS("429", "too many requests")
].join("|"), "i");
/** The variables of the model providers and gateways that Omega calls: a missing one is the model's key. */
const MODEL_KEY = /^(?:OPENAI|ANTHROPIC|GOOGLE|GEMINI|VERTEX|GROQ|OPENROUTER|XAI|DEEPSEEK|MISTRAL|AGENTCC|OMEGA|AZURE|AWS)_/;
/** Core's own sentences about a model without a key (model-spec-hints.ts missingKeyMessage), whatever the variable is called there: a provider that a project adds has a name of its own. */
const OF_THE_MODEL = /\bno api key for \S|needs? (?:google |\w+ )?credentials/i;
/** The key of another service (a search, a store) that the step's code did not find: the error names its variable and none of a model's. */
function serviceKeyOf(error: string): string | undefined {
  if (!MISSING.test(error) || OF_THE_MODEL.test(error) || modelOf(error) !== undefined) return undefined;
  const names = new Set(error.match(/\b[A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:KEY|TOKEN|SECRET)\b/g));
  return names.size !== 1 || [...names].some((name) => MODEL_KEY.test(name)) ? undefined : [...names][0];
}
/** Omega's error for a provider's refusal (core model-provider-http-error.ts): whose it is, the status, and its response. */
const ANSWERED = /\bmodel provider (\S+) failed: (\d{3})\b\s*([\s\S]*)/i;
/** What a provider refuses that waiting does not cure, or that is no fault of the request; read in its own answer only. */
const NO_CREDIT = /insufficient[_ ]quota|exceeded your current quota|credit balance is too low|insufficient (?:credits?|balance|funds)|out of credits?|payment required/i;
const TOO_LONG = /context_length_exceeded|maximum context length|prompt is too long|input is too long|exceeds? (?:the )?context (?:window|limit)|input token count .{0,40}exceeds/i;
const UNKNOWN_MODEL = /model_not_found|the model .{1,120} does not exist|"not_found_error"[\s\S]{0,40}"message"\s*:\s*"model:|models\/\S+ is not found/i;
const OVERLOADED = /overloaded/i;
const TIMEOUT = /(timed out|deadline.?exceeded|\betimedout\b|no reply from|timeout (?:after|exceeded|reached|elapsed|of \d))/i;
const CODE = /(no longer loads|cannot find module|failed to load (?:module|the (?:agent|workflow|entry))|ReferenceError: .* is not defined at module)/i;

/** Node kinds whose step calls a model itself (a nested workflow's or map's error is its child step's, carried up). */
const MODEL_STEPS: ReadonlySet<string> = new Set(["agent", "decision", "workflow", "map"]);

/** The seconds a rate-limit message asks to wait ("retry after 20s", "Retry-After: 20", "try again in 20 seconds"). */
export function waitSecondsOf(error: string): number | undefined {
  const match = /(?:retry[- ]after:?\s*|try again in\s*)(\d{1,4})\s*(?:s\b|sec|seconds?)?/i.exec(error);
  if (match === null) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/**
 * The model a message names, whole, if it names one: `vertex:gemini-3.5-flash`, `vertex:gemini-3.5-flash@global`,
 * `openrouter:google/gemini-3.5-flash`, `openrouter:google/gemini-3.5-flash:free`. Never `status:400` (a model id has a
 * letter after its colon), and never a sentence's own colon ("failed: 401").
 */
export function modelOf(error: string): string | undefined {
  return /\b([a-z][a-z0-9-]*:(?=[a-z0-9._\-/@:]*[a-z])[a-z0-9][a-z0-9._\-/@]*(?::[a-z0-9][a-z0-9._\-/@]*)*)\b/i.exec(error)?.[1];
}

/** "Agent a denies web_search, but provider p searched anyway (…). The run stops.": the denied tool's name. */
const DENIED_RAN = /\bdenies ([a-z][a-z0-9_]*), but provider \S+ [^.]*\banyway\b/;

/** Core's words when the journal holds a call that had begun, or had failed, before this run went on: it was not sent again. */
const UNKNOWN_OUTCOME = /\bDurable tool step \S+ is (started|failed); its external effect is indeterminate\b/;

/**
 * `declared` is the model the step's node declares (its graph `config.model`), used when the error names none (a
 * provider's token exchange names no model).
 */
export function failureCause(error: string | undefined, nodeKind: string, declared?: string): FailureCause {
  const text = error ?? "";
  const callsModel = MODEL_STEPS.has(nodeKind);
  const begun = UNKNOWN_OUTCOME.exec(text);
  if (begun !== null) {
    return { kind: "unknown-outcome", headline: begun[1] === "started"
      ? "This call had begun when the run was cut off, and whether it was done is not known. It was not sent again."
      : "This call failed before, and what it had done by then is not known. It was not sent again.",
      next: "Look whether it was done before you run it again.", waitSeconds: undefined };
  }
  // Core's words when the provider ran a tool the agent denies (DeniedToolUnavailableError): the error says it all; the
  // next step is what removes the conflict.
  const denied = callsModel ? DENIED_RAN.exec(text) : null;
  if (denied !== null) {
    const tool = denied[1]!;
    const does = tool === "web_search" ? "search" : tool === "web_fetch" ? "fetch pages" : `run ${tool}`;
    return { kind: "denied-tool", headline: undefined, next: `Remove ${tool} from deniedTools, or use a model that does not ${does}.`, waitSeconds: undefined };
  }
  const serviceKey = callsModel ? serviceKeyOf(text) : undefined;
  if (serviceKey !== undefined) {
    return { kind: "step", headline: `This step did not find ${serviceKey}.`, waitSeconds: undefined,
      next: `Set ${serviceKey} where the agent is started, and start it again. A LangGraph graph gets it only when langgraph.json names it under "env" too: "env": { "${serviceKey}": "" }.` };
  }
  if (callsModel && (CREDENTIALS.test(text) || REFUSED_KEY.test(text))) {
    const model = modelOf(text) ?? (declared === undefined || declared === "" ? undefined : declared);
    return {
      kind: "credentials", headline: `${model ?? "The model"} could not be reached with the credentials this machine has.`,
      next: credentialsNext(false), waitSeconds: undefined, credentials: MISSING.test(text) ? "missing" : "refused",
      ...(model === undefined ? {} : { model })
    };
  }
  const answered = callsModel ? ANSWERED.exec(text) : null;
  if (answered !== null) {
    const [, id, status, answer] = answered as unknown as [string, string, string, string];
    const who = providerName(modelOf(text) ?? (id.includes(":") || declared === undefined || declared === "" ? `${id}:` : declared));
    if (status === "402" || NO_CREDIT.test(answer) && !passes(answer)) {
      return { kind: "no-credit", headline: `${who} says that this account has no credit left.`,
        next: "Add credit to the account, or use another model. Then press Retry this step: the steps before it are reused.", waitSeconds: undefined };
    }
    if (TOO_LONG.test(answer)) {
      return { kind: "too-long", headline: "This step was given more text than the model takes.",
        next: "Give the step less text, or use a model that takes more. The same text is refused again.", waitSeconds: undefined };
    }
    if (UNKNOWN_MODEL.test(answer)) {
      return { kind: "unknown-model", headline: `${who} does not know this model, or this account may not use it.`,
        next: "Correct the model's name in your code, or use another one. Then press Retry this step.", waitSeconds: undefined };
    }
    if (status === "529" || OVERLOADED.test(answer)) {
      return { kind: "overloaded", headline: `${who} has too much to do at the moment.`, next: "Wait a little, then press Retry this step: the steps before it are reused.", waitSeconds: undefined };
    }
  }
  if (callsModel && RATE.test(text)) {
    const waitSeconds = waitSecondsOf(text);
    return {
      kind: "rate-limit", headline: waitSeconds === undefined ? "The provider asked to slow down." : `The provider asked to wait ${waitSeconds} s.`,
      next: undefined, waitSeconds
    };
  }
  if (TIMEOUT.test(text)) return { kind: "timeout", headline: "No reply came back in time.", next: undefined, waitSeconds: undefined };
  if (CODE.test(text)) {
    return { kind: "code", headline: "Your code no longer loads.", next: "Fix the file and save it; omega dev reloads it. Then press Retry this step.", waitSeconds: undefined };
  }
  return { kind: nodeKind === "tool" ? "tool" : "step", headline: undefined, next: undefined, waitSeconds: undefined };
}

/**
 * What to do next about credentials: with the Add a model sheet on offer (omega dev serves `model-keys`), the sheet
 * and then the step again; without it, set the key where omega dev reads it (under omega serve, `deployment`: in the
 * deployment's environment), then Retry this step.
 */
export function credentialsNext(canAddModel: boolean, deployment = false): string {
  if (canAddModel) return "Add a model, and this step runs again: the steps before it are reused.";
  // omega serve: a deployment takes credentials from its environment only.
  return deployment
    ? "Whoever runs this deployment sets the model's key in its environment and deploys again. Then press Retry this step: the steps before it are reused."
    : "Set the model's key for omega dev, then press Retry this step: the steps before it are reused.";
}

/** What to do next where this step cannot be retried: the same, and then the whole run again. */
export const nextWithoutRetry = (next: string): string =>
  next.replace(/\b([Tt])hen press Retry this step(?:: the steps before it are reused)?\./, "$1hen run it again from the start.");

/** The company behind a model id's provider prefix, as people call it (`vertex:` and `google:` are Google). */
export function providerName(model: string | undefined): string {
  const prefix = model?.split(":")[0]?.toLowerCase();
  switch (prefix) {
    case "vertex": case "google": case "gemini": return "Google";
    case "openai": return "OpenAI";
    case "anthropic": case "claude": return "Anthropic";
    case "groq": return "Groq";
    case "openrouter": return "OpenRouter";
    case "xai": case "grok": return "xAI";
    case "deepseek": return "DeepSeek";
    case "mistral": return "Mistral";
    default: return "The provider";
  }
}

/** Gemini says "exceeded your current quota" of its limit per minute too: with a short wait named, it passes (core model-provider-http-error.ts). */
const passes = (answer: string): boolean => /retry(?:delay|[- ]after| in)\W{0,6}\d/i.test(answer) && !/insufficient[_ ]quota|per[ _-]?day/i.test(answer);

/** The provider's own short reason inside its response body (`error_description`, else `message`), when it gave one. */
export function providerReason(error: string): string | undefined {
  const reason = saidIn(error, 200)?.replace(/\.$/, "");
  return reason === undefined || reason === "" ? undefined : reason;
}

function saidIn(response: string, most: number): string | undefined {
  const field = (name: string) => new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){1,${most}})"`).exec(response)?.[1];
  const said = field("error_description") ?? field("message");
  if (said === undefined) return undefined;
  try { return (JSON.parse(`"${said}"`) as string).trim(); } catch { return said.replace(/\\(.)/g, "$1").trim(); }
}

/**
 * The error as the card and the map show it: as recorded, except a provider's refusal. Of credentials it is said in one
 * sentence (who refused, and the provider's own short reason when it gave one); of anything else it is the sentence in the
 * provider's response. Never the raw response, and Omega's own sentence about a key, which names what to set, stays.
 */
export function failureDisplayText(error: string | undefined, cause: FailureCause): string {
  if (cause.kind === "credentials" && cause.credentials === "refused" && !REFUSED_KEY.test(error ?? "")) {
    const reason = error === undefined ? undefined : providerReason(error);
    return `${providerName(cause.model)} refused the credentials Studio found on this machine${reason === undefined ? "." : ` (${reason}).`}`;
  }
  const answered = cause.kind === "tool" || cause.kind === "code" || cause.kind === "credentials" ? null : ANSWERED.exec(error ?? "");
  const said = answered === null ? undefined : saidIn(answered[3]!, 1_000);
  if (said !== undefined && said !== "") return said;
  return error ?? "The step failed without a message.";
}
