// Why a step failed, in words that lead to the fix (STUDIO-10X §6.9): one concern, pure. The error the run recorded is
// shown as it was written, with one exception: a provider that refused a model's credentials answers with its own
// response body (JSON, a grant error), which goes to Raw events and the run record, never the calm card or the map; the
// card says in one sentence who refused (the model's provider) and why, when the response says why. Missing credentials
// are Studio's own sentence, which names the variables to set, so it is shown as written. This adds the cause the text
// names, and what to do next. A cause is
// named only when the text says it (a key refused, a rate limit, a timeout, code that no longer loads); anything else
// is the step's own error with "Retry this step". Nothing here guesses a cause the text does not state: a model's key
// and a provider's rate limit are named only for a step that calls a model (never a tool, whose own words, "permission
// denied" on a file or "no order A-403", are about something else), and only from a provider's own phrasing (a status
// code beside its word, "API key", "credentials"), never from a bare number or word that a step's data can contain.
// The model a step calls is the one its error names, else the one its graph node declares (`config.model`). A key or token
// that the error names is said by its name, and a key that is no model provider's is never called the model's.

export type FailureCauseKind = "credentials" | "variable" | "rate-limit" | "timeout" | "code" | "tool" | "step" | "denied-tool" | "open-call";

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
  /** The name of the environment variable that the step asked for and did not get: always for `variable`, for `credentials` when the error names it. */
  readonly variable?: string;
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
// The name of a key or token in capitals. Those of a model provider reach an agent process by themselves, and "the model" is right for them.
const KEY_NAME = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN)";
const NAMED_KEY = new RegExp(`\\b${KEY_NAME}\\b`, "g");
const MODEL_KEY = new RegExp("^(?:AGENTCC|ANTHROPIC|AZURE|AZURE_OPENAI|CEREBRAS|CO|COHERE|DASHSCOPE|DEEPINFRA|DEEPSEEK|FIREWORKS|GEMINI|GOOGLE|GROQ|HEROKU"
  + "|HEROKU_INFERENCE|MISTRAL|MOONSHOT|MOONSHOTAI|OLLAMA|OMEGA_MODEL|OPENAI|OPENROUTER|SAMBANOVA|TOGETHER|XAI)_(?:API_KEY|KEY|AUTH_TOKEN|AD_TOKEN)$");
// Core's own sentences about a model without a key, whatever the variable is called there (a provider that a project declares).
const OF_THE_MODEL = /\bno api key for \S|needs? (?:google |\w+ )?credentials/i;
// What says that such a name has no value: Python's KeyError, "X is not set", "X must be set", "set the X environment variable".
const UNSET = new RegExp([
  `KeyError: ["']((?:[A-Z0-9]+_)*(?:(?:API|ACCESS|AUTH|SECRET)_KEY|[A-Z0-9]+_TOKEN))["']`,
  `\\b(${KEY_NAME})\\b["'\`]?(?: (?:environment|env) (?:variable|var))?(?:(?: (?:is|was))? (?:not set|not defined|not found|not configured|unset|missing|undefined|empty|required)| (?:must|has to|needs to) be (?:set|defined|provided))\\b`,
  `\\b(?:[Ss]et(?:ting)?|[Aa]dd|[Dd]efine|[Pp]rovide|[Ee]xport|[Mm]issing|[Rr]equires?|[Nn]eeds?)(?: (?:the|an?|your|required))?(?: (?:environment|env) (?:variable|var))?:? ["'\`]?(${KEY_NAME})\\b`
].join("|"));
// A key that is there and was turned down is not a missing one.
const TURNED_DOWN = new RegExp(["\\b(?:invalid|incorrect|expired|refused|rejected|revoked)\\b", "to a valid", STATUS("401|403", "unauthori[sz]ed|forbidden")].join("|"), "i");
/** The key or token that the error says has no value. */
function unsetVariable(text: string): string | undefined {
  const found = TURNED_DOWN.test(text) ? null : UNSET.exec(text);
  return found?.[1] ?? found?.[2] ?? found?.[3];
}
/** The error names keys, and none of them is a model provider's: what it says of a key is not about the model. */
function aboutAnotherKey(text: string): boolean {
  const names = text.match(NAMED_KEY) ?? [];
  return names.length > 0 && !names.some((name) => MODEL_KEY.test(name));
}
const RATE = new RegExp([
  "rate.?limit", "resource.?exhausted", "quota exceeded", "too many requests", STATUS("429", "too many requests")
].join("|"), "i");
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

/**
 * Core's words when a run that goes on finds a call it has started and has no end of. An agent's step names the tool, a tool
 * step does not.
 */
const OPEN_CALL = /its external effect is indeterminate, so Omega will not execute it again\.(?: The step is a call of ([^\s,]+),)?/;

/**
 * `declared` is the model the step's node declares (its graph `config.model`), used when the error names none (a
 * provider's token exchange names no model).
 */
export function failureCause(error: string | undefined, nodeKind: string, declared?: string): FailureCause {
  const text = error ?? "";
  const callsModel = MODEL_STEPS.has(nodeKind);
  const open = OPEN_CALL.exec(text);
  if (open !== null) {
    return {
      kind: "open-call", headline: "Omega was cut off in the middle of a call and does not know how it ended.",
      next: open[1] === undefined
        ? "If it did not, start a new run: Retry stops at this call again."
        : `Then tell the agent what you found. Retry can run ${open[1]} a second time, and the calls before it.`,
      waitSeconds: undefined
    };
  }
  // Core's words when the provider ran a tool the agent denies (DeniedToolUnavailableError): the error says it all; the
  // next step is what removes the conflict.
  const denied = callsModel ? DENIED_RAN.exec(text) : null;
  if (denied !== null) {
    const tool = denied[1]!;
    const does = tool === "web_search" ? "search" : tool === "web_fetch" ? "fetch pages" : `run ${tool}`;
    return { kind: "denied-tool", headline: undefined, next: `Remove ${tool} from deniedTools, or use a model that does not ${does}.`, waitSeconds: undefined };
  }
  const ofTheModel = callsModel && (REFUSED_KEY.test(text) || OF_THE_MODEL.test(text) || modelOf(text) !== undefined);
  const variable = unsetVariable(text);
  // A key of another service than the model's: a search, a database.
  if (variable !== undefined && !ofTheModel && !MODEL_KEY.test(variable)) {
    return { kind: "variable", headline: `This step needs ${variable} and does not have it.`, next: variableNext(variable), waitSeconds: undefined, variable };
  }
  if (callsModel && (ofTheModel || !aboutAnotherKey(text)) && (CREDENTIALS.test(text) || REFUSED_KEY.test(text))) {
    const model = modelOf(text) ?? (declared === undefined || declared === "" ? undefined : declared);
    return {
      kind: "credentials", headline: `${model ?? "The model"} could not be reached with the credentials this machine has.`,
      next: credentialsNext(false), waitSeconds: undefined, credentials: MISSING.test(text) ? "missing" : "refused",
      ...(model === undefined ? {} : { model }), ...(variable === undefined ? {} : { variable })
    };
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
export function credentialsNext(canAddModel: boolean, deployment = false, canRetry = true): string {
  if (canAddModel) return "Add a model, and this step runs again: the steps before it are reused.";
  // omega serve: a deployment takes credentials from its environment only.
  if (deployment) return `Whoever runs this deployment sets the model's key in its environment and deploys again. ${thenAgain(canRetry)}`;
  return canRetry ? "Set the model's key for omega dev, then press Retry this step: the steps before it are reused." : "Set the model's key for omega dev, then send it again.";
}
/** How the step runs again: Retry where it is on offer, else the same message once more. */
const thenAgain = (canRetry: boolean): string => canRetry ? "Then press Retry this step: the steps before it are reused." : "Then send it again.";

export const LANGGRAPH_FILE = /(?:^|\/)langgraph\.json$/;
/**
 * What to do next about a variable that the step needs, by where its entry comes from (`module`): langgraph.json lists the
 * names that its graphs get, and a found project (the graphs of a Python one too) loads its own.
 */
export function variableNext(name: string, { module, deployment = false, canRetry = true }: { readonly module?: string | undefined; readonly deployment?: boolean; readonly canRetry?: boolean } = {}): string {
  if (deployment) return `Whoever runs this deployment sets ${name} in its environment and deploys again. ${thenAgain(canRetry)}`;
  if (module !== undefined && LANGGRAPH_FILE.test(module)) {
    return `Set ${name} in the shell where you start omega dev, add "${name}": "" to "env" in langgraph.json, or the line ${name}= to the file that "env" names, and start it again. ${thenAgain(canRetry)}`;
  }
  if (module?.startsWith("omega:") === true) {
    return `Load ${name} in the project, for example from a .env file, or add "${name}": "" to "env" in langgraph.json when the project has one. Of the keys in your shell only the model providers' ones reach this agent by themselves. ${thenAgain(canRetry)}`;
  }
  return `Set ${name} in the shell where you start omega dev and start it again. ${thenAgain(canRetry)}`;
}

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

/** The provider's own short reason inside its response body (`error_description`, else `message`), when it gave one. */
export function providerReason(error: string): string | undefined {
  const said = /"error_description"\s*:\s*"((?:[^"\\]|\\.){1,200})"/.exec(error)?.[1] ?? /"message"\s*:\s*"((?:[^"\\]|\\.){1,200})"/.exec(error)?.[1];
  const reason = said?.replace(/\\(.)/g, "$1").trim().replace(/\.$/, "");
  return reason === undefined || reason === "" ? undefined : reason;
}

/**
 * The error as the card and the map show it: as recorded, except a refusal of credentials, which is said in one
 * sentence (who refused, and the provider's own short reason when it gave one), never as the provider's raw response, and
 * a call without a known end, which is said without the ids of the journal (Raw events and the run record keep them).
 * Core's own sentence for a refused key is already one sentence, so it stays.
 */
export function failureDisplayText(error: string | undefined, cause: FailureCause): string {
  if (cause.kind === "credentials" && cause.credentials === "refused" && !REFUSED_KEY.test(error ?? "")) {
    const reason = error === undefined ? undefined : providerReason(error);
    return `${providerName(cause.model)} refused the credentials Studio found on this machine${reason === undefined ? "." : ` (${reason}).`}`;
  }
  if (cause.kind === "open-call") return `${OPEN_CALL.exec(error ?? "")?.[1] ?? "The call"} may have gone through. Check there first.`;
  return error ?? "The step failed without a message.";
}
