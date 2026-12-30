/**
 * browser-error-codes — stable machine codes carried inside browser tool failure messages.
 *
 * A tool failure reaches the model, and the completion guard, as a serialized string. Prose in that
 * string cannot be a contract: "found no visible table" and "tableIndex 3 is unavailable" read almost
 * identically and mean opposite things — one says the document has nothing to aggregate, the other
 * says the caller asked for the wrong one of several tables. A consumer that has to tell them apart
 * must branch on a CODE, exactly as the TUI's own taxonomy makes `[TUI-TOOL-001]` (recoverable) and
 * `[TUI-TURN-001]` (fatal) distinguishable despite rendering the same sentence.
 *
 * Its own module because both `index.ts` and `table-aggregate.ts` raise these, and a constant that
 * lives in either one makes the pair circular.
 */

/**
 * The page has NO aggregatable tabular structure — a fact about the DOCUMENT, not about this call.
 * Re-issuing the call cannot change it.
 *
 * Raised only when the snapshot contains zero visible tables. A wrong `tableIndex` against a page
 * that HAS tables deliberately does not carry it: that one is the caller's mistake and is fixed by
 * asking again with a valid index.
 *
 * MEASURED COST of not having it: `webvoyager-wolfram-alpha-43`. The page states the answer in a
 * rendered result panel with no table anywhere, so the aggregate failed for the only possible reason.
 * The browser completion guard, unable to read prose, went on requiring "a successful
 * `browser_table_aggregate` result whose `complete` field is true" before the agent could answer — and
 * the agent, which had already read the correct value off the page, declined to commit to it, citing
 * our own unsatisfiable requirement. The official grader scored the one fact it did state as CORRECT
 * and the run as a failure.
 */
export const OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE = "[OMEGA_BROWSER_NO_AGGREGATABLE_TABLE]" as const;


/** The code a `BrowserObservationSuspendedError` carries in `code` and at the start of its message. */
export const OMEGA_BROWSER_OBSERVATION_SUSPENDED_CODE = "[OMEGA_BROWSER_OBSERVATION_SUSPENDED]" as const;
/** The code a `BrowserWorkspaceBindingError` carries in `code` and at the start of its message. */
export const OMEGA_BROWSER_WORKSPACE_BINDING_CODE = "[OMEGA_BROWSER_WORKSPACE_BINDING]" as const;
/** The code a `BrowserAttachOnlyError` carries in `code` and at the start of its message. */
export const OMEGA_BROWSER_ATTACH_ONLY_CODE = "[OMEGA_BROWSER_ATTACH_ONLY]" as const;
/** The code a `BrowserCdpAttachError` carries in `code` and at the start of its message. */
export const OMEGA_BROWSER_CDP_ATTACH_FAILED_CODE = "[OMEGA_BROWSER_CDP_ATTACH_FAILED]" as const;
/** The code a `BrowserSchemaOnlyError` carries in `code` and at the start of its message. */
export const OMEGA_BROWSER_SCHEMA_ONLY_CODE = "[OMEGA_BROWSER_SCHEMA_ONLY]" as const;

/**
 * Thrown when a browser tool would capture the page for the model while a person holds control of the browser,
 * or when a take-over began during the call.
 */
export class BrowserObservationSuspendedError extends Error {
  readonly code = OMEGA_BROWSER_OBSERVATION_SUSPENDED_CODE;
  constructor() {
    super(`${OMEGA_BROWSER_OBSERVATION_SUSPENDED_CODE} Native browser evidence capture is unavailable: observation is suspended during human take-over.`);
    this.name = "BrowserObservationSuspendedError";
  }
}
/**
 * Thrown when the `workspaceBinding` option is not a plain object with a valid `workspaceId`, an optional valid
 * `profileId` and nothing else. A valid id is a non-empty string of at most 1,024 characters with no leading or
 * trailing whitespace.
 */
export class BrowserWorkspaceBindingError extends TypeError {
  readonly code = OMEGA_BROWSER_WORKSPACE_BINDING_CODE;
  constructor() {
    super(`${OMEGA_BROWSER_WORKSPACE_BINDING_CODE} workspaceBinding requires a plain object with a non-empty workspaceId and optional non-empty profileId.`);
    this.name = "BrowserWorkspaceBindingError";
  }
}
/**
 * Thrown when qualified attachment (`attachOnly`) cannot go ahead: its options are invalid or include ones that
 * attach-only mode does not allow, debug logging is on or cannot be checked, the host's `trustedAttachResolver`
 * gives no usable endpoint, or attaching fails. An attach-only provider never launches a browser in its place.
 *
 * One reason is told apart, because the caller can act on it: every browser is in use. A `trustedAttachResolver`
 * says so by throwing `new BrowserAttachOnlyError("LIMIT_REACHED")`. The message is written for the model that reads it.
 */
export class BrowserAttachOnlyError extends Error {
  readonly code = OMEGA_BROWSER_ATTACH_ONLY_CODE;
  /** `LIMIT_REACHED` when every browser is in use, so a later try can work. Undefined for any other refusal. */
  readonly reason: "LIMIT_REACHED" | undefined;
  constructor(reason?: "LIMIT_REACHED") {
    super(`${OMEGA_BROWSER_ATTACH_ONLY_CODE} ${reason === "LIMIT_REACHED"
      ? "All browsers are in use right now. Do not try again in this answer: go on with what does not need a browser, and tell the person once that they can try again in a few minutes."
      : "Qualified browser attachment is unavailable."}`);
    this.name = "BrowserAttachOnlyError";
    this.reason = reason === "LIMIT_REACHED" ? reason : undefined;
  }
}
/**
 * Thrown by `execute` of each tool that `createBrowserToolSchemaTemplates` returns: those tools carry the schemas
 * only and cannot run.
 */
export class BrowserSchemaOnlyError extends Error {
  readonly code = OMEGA_BROWSER_SCHEMA_ONLY_CODE;
  constructor() {
    super(`${OMEGA_BROWSER_SCHEMA_ONLY_CODE} Browser schema templates cannot execute.`);
    this.name = "BrowserSchemaOnlyError";
  }
}
/** Value-free transport diagnostics; these codes never include exception or endpoint text. */
export type BrowserCdpAttachFailureReason =
  | "CONNECTION_REFUSED"
  | "UPGRADE_REJECTED"
  | "TLS_HANDSHAKE_FAILED"
  | "UNKNOWN";

/** Inspect a bounded cause chain transiently; neither a raw error nor any of its fields is retained. */
function cdpAttachFailureReason(error: unknown): BrowserCdpAttachFailureReason {
  const seen = new Set<object>();
  for (let depth = 0; depth < 4 && error !== null && typeof error === "object"; depth += 1) {
    if (seen.has(error)) break;
    seen.add(error);
    try {
      // Own data fields only: diagnosing a failure must not invoke an exception's arbitrary getters.
      const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
      const message = Object.getOwnPropertyDescriptor(error, "message")?.value;
      const diagnostic = (typeof code === "string" ? code.slice(0, 128) : "") + "\n" +
        (typeof message === "string" ? message.split("\nCall log:", 1)[0]!.slice(0, 4096) : "");
      if (/\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED)\b/iu.test(diagnostic)) return "CONNECTION_REFUSED";
      if (/unexpected server response:\s*[1-5]\d{2}\b|\b(?:401 Unauthorized|403 Forbidden)\b/iu.test(diagnostic)) return "UPGRADE_REJECTED";
      if (/\b(?:EPROTO|ERR_TLS_[A-Z_]+|ERR_SSL_[A-Z_]+|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b|(?:tls|ssl)[^\n]*(?:handshake|certificate)|self[- ]signed certificate/iu.test(diagnostic)) return "TLS_HANDSHAKE_FAILED";
      error = Object.getOwnPropertyDescriptor(error, "cause")?.value;
    } catch { break; }
  }
  return "UNKNOWN";
}

/** Do not retain Playwright's message, stack, causes, URL or call log. Only fixed class/reason allowlists survive. */
export class BrowserCdpAttachError extends Error {
  readonly code = OMEGA_BROWSER_CDP_ATTACH_FAILED_CODE;
  readonly reason: BrowserCdpAttachFailureReason;
  constructor(error: unknown) {
    const cause = new Error("CDP transport failed.");
    try {
      const name = (error as { name?: unknown } | null)?.name;
      if (typeof name === "string" && ["Error", "TypeError", "RangeError", "TimeoutError", "AbortError"].includes(name)) cause.name = name;
    } catch { /* An untrusted accessor is not diagnostic authority. */ }
    super(`${OMEGA_BROWSER_CDP_ATTACH_FAILED_CODE} Browser CDP attachment failed.`, { cause });
    this.name = "BrowserCdpAttachError";
    this.reason = cdpAttachFailureReason(error);
  }
}
