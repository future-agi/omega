import type { OmegaAgentCompactionFailure } from "./types.js";

/** An identifier-shaped provider error code (`unsupported_parameter`, `context_length_exceeded`); anything else is dropped. */
const CODE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
/** The error code inside a provider's JSON error envelope as quoted in a failure message. Only the token is read. */
const ENVELOPE_CODE = /"code"\s*:\s*"([A-Za-z0-9][A-Za-z0-9_.:-]{0,63})"/;
/**
 * A 400 or 422 refusing an output-token field itself (OpenAI: "Unsupported parameter: 'max_tokens' is not supported with
 * this model", `"param": "max_tokens"`), not one about its value or the context length.
 */
const FIELD = "(?:max_tokens|max_completion_tokens|max_output_tokens)";
const REFUSES_OUTPUT_CAP = new RegExp(`(?:unsupported|unrecognized|unknown|extra)[^"\\n]{0,40}\\b${FIELD}\\b|\\b${FIELD}\\b[^"\\n]{0,40}(?:is not supported|not supported|unsupported|not permitted|not allowed)|"param"\\s*:\\s*"${FIELD}"`, "i");

/** The error and its causes, nearest first, through at most eight own `cause` links. */
function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  let entry = error;
  while (entry !== null && typeof entry === "object" && out.length < 8 && !out.includes(entry)) {
    out.push(entry);
    entry = Object.getOwnPropertyDescriptor(entry, "cause")?.value;
  }
  return out;
}

function ownValue(entry: unknown, key: string): unknown {
  if (entry === null || typeof entry !== "object") return undefined;
  const field = Object.getOwnPropertyDescriptor(entry, key);
  return field && Object.hasOwn(field, "value") ? field.value : undefined;
}

function ownString(entry: unknown, key: string): string | undefined {
  const value = ownValue(entry, key);
  return typeof value === "string" ? value : undefined;
}

function httpStatus(error: unknown): number | undefined {
  for (const entry of chain(error)) {
    const status = ownValue(entry, "status");
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return undefined;
}

function messageOf(entry: unknown): string {
  return entry instanceof Error ? entry.message : ownString(entry, "message") ?? "";
}

/**
 * A failed summary call as status and code only. The code is the error's own `code` field when it is a short
 * identifier, else the `code` of the provider's JSON error envelope quoted in the message; the body is not kept.
 */
export function summaryFailureOf(error: unknown): OmegaAgentCompactionFailure {
  const status = httpStatus(error);
  let code: string | undefined;
  for (const entry of chain(error)) {
    const own = ownString(entry, "code");
    code = own !== undefined && CODE_TOKEN.test(own) ? own : ENVELOPE_CODE.exec(messageOf(entry))?.[1];
    if (code !== undefined) break;
  }
  return { kind: "provider_error", ...(status !== undefined ? { status } : {}), ...(code !== undefined ? { code } : {}) };
}

/** True when the route answered 400 or 422 refusing an output-token field, so the request without a cap can succeed. */
export function refusesOutputCap(error: unknown): boolean {
  const status = httpStatus(error);
  if (status !== 400 && status !== 422) return false;
  return chain(error).some((entry) => REFUSES_OUTPUT_CAP.test(messageOf(entry)));
}
