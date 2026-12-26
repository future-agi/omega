import { withoutSecretsOnCard, withoutShownSecrets, type PathsAre } from "../shown-secrets.js";
import { credentialValueMustBeHidden, isCredentialKeyName } from "../credential-value.js";
import { countAddedRedactionSpans, hasHiddenApprovalText, sanitizeExternalTerminalText, stringifyTerminalSafeJson } from "../terminal-text-sanitizer.js";
import { currentHeldSecretValues, currentHeldStoreSecretValues } from "../../connect/known-secret-values.js";
import { sanitizeApprovalText } from "../approval-visible-text.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiThinking, TuiTool } from "./types.js";

/**
 * Longest failure cause rendered inline in the terminal. The protected diagnostic sink keeps 512
 * chars; the visible line is shorter so one failure can never push the transcript off screen.
 */
const TUI_ERROR_CAUSE_MAX_CHARS = 240;

/**
 * The redacted, single-line cause of a failure — the SAME derivation the protected lifecycle sink
 * records (`name: message` through `safeTuiText`; the sink has paths masked), collapsed to one line and capped for the
 * terminal. Exported so the controller's lifecycle detail and its user-visible copy can never drift
 * apart: one redaction, one truncation rule, two sinks.
 */
export function safeTuiErrorDetail(error: unknown, maxChars = TUI_ERROR_CAUSE_MAX_CHARS, paths: PathsAre = "shown"): string {
  const raw = error instanceof Error
    ? `${error.name}: ${error.message.trim().length > 0 ? error.message : "no message"}`
    : `UnknownError: ${String(error)}`;
  return safeTuiDetailText(raw, maxChars, paths);
}

/**
 * The shared redaction + one-line collapse + cap, for a cause that is ALREADY a rendered failure message
 * rather than a thrown value — a `ToolResult.error`, a provider `error` field.
 *
 * Split out so such a message keeps the SAME redaction and truncation rule as a thrown one without acquiring
 * a fabricated `UnknownError:` class name in front of a sentence that is already the diagnosis.
 * {@link safeTuiErrorDetail} keeps its own contract unchanged: it labels a thrown value, always.
 */
export function safeTuiDetailText(text: string, maxChars = TUI_ERROR_CAUSE_MAX_CHARS, paths: PathsAre = "shown"): string {
  const detail = safeTuiTextDetailed(text, true, paths).text.replace(/\s+/g, " ").trim();
  if (detail.length === 0) return "no cause reported";
  if (detail.length <= maxChars) return detail;
  // The ellipsis counts against `maxChars` too — a caller sizing a box asked about the TOTAL that
  // will render, not the content before the mark that says more was cut.
  const budget = Math.max(0, maxChars - ELLIPSIS.length);
  return `${truncateAtWordBoundary(detail, budget)}${ELLIPSIS}`;
}

const ELLIPSIS = "…";

/** Punctuation that only ever joined the words just removed — trimmed so a truncated cause never
 * dangles a promise the ellipsis already took (`"...with short,…"`). Whitespace too, so a trim that
 * lands on a space doesn't leave a gap before the mark. */
const DANGLING_JOIN_PUNCTUATION_RE = /[\s,;:\-–—]+$/u;

/**
 * Cut at the last space at or before `maxChars` instead of mid-word — a headline that ends
 * "...to the specifi…" reads as the product breaking, not as a deliberate summary. Only backs off to
 * that boundary when it keeps a reasonable share of the budget; one long unbroken token (a URL, a
 * hash, a stack of repeated characters) falls back to the plain hard cut rather than collapsing to
 * almost nothing. Either way, trailing join punctuation is stripped before the ellipsis is added.
 */
function truncateAtWordBoundary(text: string, maxChars: number): string {
  const slice = text.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice;
  return cut.replace(DANGLING_JOIN_PUNCTUATION_RE, "");
}

/**
 * The last boundary before text controlled by a provider, tool, connector, or OS reaches Ink.
 *
 * The stable code correlates a failure with the protected diagnostic sink. It is NOT a diagnosis on
 * its own, so a caller that holds the exception passes it as `cause`: the cause crosses only after
 * `safeTuiErrorDetail` applies the exact redaction (`safeTuiText`) already required of every other
 * external string this module forwards — provider deltas, tool output, approval prompts — plus a
 * one-line cap. Credentials, URL userinfo, and machine-local credential paths are removed by that
 * pass; withholding the remaining sentence only leaves the operator with nothing to act on. Omitting
 * `cause` keeps the previous copy byte-identical.
 */
export function safeTuiError(code: string, action: string, cause?: unknown): string {
  const head = `${action} couldn't complete. [${code}]`;
  const tail = "Check the connection and configuration, then retry.";
  if (cause === undefined) return `${head} ${tail}`;
  // A STRING cause is an already-rendered failure message (a `ToolResult.error`); a thrown value gets the
  // `name: message` labelling. Both take the identical redaction, collapse, and cap.
  const detail = typeof cause === "string" ? safeTuiDetailText(cause) : safeTuiErrorDetail(cause);
  return `${head} ${detail}\n${managedRefusalAdvice(cause instanceof Error ? cause.message : String(cause)) ?? tail}`;
}

const CREDENTIAL_QUERY_PARAM_RE = /^(?:access_?token|api_?key|auth|key|passwd|password|secret|sig|signature|token)$/iu;

function looksLikeFilesystemPath(value: string): boolean {
  if (/^(?:\.\.?\/|~\/|[A-Za-z]:[\\/]|\\\\)/u.test(value)) return true;
  if (value.startsWith("/") && !/[+=\s]/u.test(value)) {
    const segments = value.slice(1).split("/").filter((s) => s.length > 0);
    if (segments.length >= 2 && segments.every((seg) => /^[A-Za-z0-9._-]+$/u.test(seg))) {
      // Distinguish Unix paths (`/home/dev/.ssh/id_ed25519`) from random mixed-case tokens.
      const hasFileExtension = /\.[A-Za-z0-9]{1,8}$/u.test(segments[segments.length - 1] ?? "");
      const mostlyLowercase = segments.every((seg) => seg === seg.toLowerCase());
      if (hasFileExtension || mostlyLowercase) return true;
    }
  }
  return false;
}

function looksLikeCredentialFreeUrl(value: string): boolean {
  if (!/^https?:\/\/\S+$/iu.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    for (const [param] of parsed.searchParams.entries()) {
      if (CREDENTIAL_QUERY_PARAM_RE.test(param)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether an ambient environment secret value is safe to string-replace in live terminal prose and
 * approval cards without corrupting ordinary words, filesystem paths, credential-free URLs, or
 * plain development identifiers (for example `POSTGRES_PASSWORD=postgres`,
 * `TLS_PRIVATE_KEY=./certs/server-key.pem`, `SSH_PRIVATE_KEY=/home/dev/.ssh/id_ed25519`,
 * `OAUTH_TOKEN=https://auth.example.com/oauth/token`, `DB_PASSWORD=my-local-development-db`,
 * `REDIS_PASSWORD=redis_dev_01`).
 */
export function isSafeForLiveTerminalMasking(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 12) return false;
  if (/^[0-9]+$/u.test(trimmed)) return false;
  if (looksLikeFilesystemPath(trimmed)) return false;
  if (looksLikeCredentialFreeUrl(trimmed)) return false;
  if (/^[A-Za-z]+$/u.test(trimmed)) {
    if (trimmed.length < 24) return false;
    // Allow high-entropy random mixed-case alpha tokens, never ordinary words or TitleCase.
    let transitions = 0;
    for (let i = 1; i < trimmed.length; i += 1) {
      const prevUpper = trimmed.charCodeAt(i - 1) >= 65 && trimmed.charCodeAt(i - 1) <= 90;
      const currUpper = trimmed.charCodeAt(i) >= 65 && trimmed.charCodeAt(i) <= 90;
      if (prevUpper !== currUpper) transitions += 1;
    }
    return transitions >= 4;
  }
  // Plain lowercase hyphen/underscore labels (e.g. `my-local-development-db`) or short
  // lowercase labels with a small numeric suffix (e.g. `redis_dev_01`).
  if (/^[a-z]+(?:[-_][a-z]+)+$/u.test(trimmed)) return false;
  if (trimmed.length < 24 && /^[a-z]+(?:[-_][a-z]+)+(?:[-_][0-9]{1,3})$/u.test(trimmed)) return false;
  const hasLower = /[a-z]/u.test(trimmed);
  const hasUpper = /[A-Z]/u.test(trimmed);
  const hasDigit = /[0-9]/u.test(trimmed);
  const hasSymbol = /[^A-Za-z0-9]/u.test(trimmed);
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
  if (classes < 2) return false;
  if (!hasDigit && !hasSymbol && /^[A-Z][a-z]+$/u.test(trimmed)) return false;
  return true;
}

function liveMaskedSecretValues(): readonly string[] {
  const storeSecrets = new Set(currentHeldStoreSecretValues());
  return currentHeldSecretValues().filter(
    (value) => (storeSecrets.has(value) && value.trim().length >= 12) || isSafeForLiveTerminalMasking(value)
  );
}

function maskHeldSecretValues(value: string, heldValues: readonly string[]): string {
  if (heldValues.length === 0 || value.length < 12) return value;
  const sorted = heldValues.length > 1 ? [...heldValues].sort((a, b) => b.length - a.length) : heldValues;
  let out = value;
  for (const secret of sorted) {
    if (secret.length >= 12 && out.includes(secret)) {
      out = out.split(secret).join("[redacted-key]");
    }
  }
  return out;
}

/** `value` without the keys that this program holds, such as one saved by `omega login`. */
export function withoutHeldSecrets(value: string): string {
  return maskHeldSecretValues(value, liveMaskedSecretValues());
}

/**
 * If `text` ends with a non-empty strict prefix of any held secret value, return the earliest index
 * where such a prefix starts so chunked streaming waits before emitting a split credential.
 */
function incompleteHeldSecretTailStart(text: string, heldValues: readonly string[]): number {
  const n = text.length;
  if (n === 0 || heldValues.length === 0) return n;
  let earliest = n;
  for (const secret of heldValues) {
    if (secret.length < 12) continue;
    const maxLen = Math.min(secret.length - 1, n);
    for (let len = maxLen; len >= 1; len -= 1) {
      const start = n - len;
      if (start >= earliest) break;
      if (text.endsWith(secret.slice(0, len))) {
        earliest = start;
        break;
      }
    }
  }
  return earliest;
}

function redactVisibleTextWithCount(value: string, maskLocalPaths = true, paths: PathsAre = "shown"): { readonly text: string; readonly maskedSpans: number } {
  const text = maskHeldSecretValues(maskLocalPaths ? withoutShownSecrets(value, paths) : withoutSecretsOnCard(value), liveMaskedSecretValues());
  const counted = countAddedRedactionSpans(value, text);
  return { text, maskedSpans: text !== value && counted === 0 ? 1 : counted };
}

/**
 * Redact a parsed receipt by SHAPE, not by key name alone.
 *
 * A key that names a credential is evidence, so its value is still hidden unless
 * `credential-value.ts` can prove the value harmless — a `<placeholder>`, a path, a number, a
 * protocol id. Hiding on the name alone replaced `/readiness`'s 327 `token` placeholders with
 * `[redacted]` and collapsed a whole `credentials` inventory to one word (OMEGA-QA-040).
 *
 * A non-credential key still recurses and still passes every string through the free-text pass, so
 * a key blob under an innocuous name is caught by the prefix/JWT rules regardless.
 */
function redactJsonValue(value: unknown, key?: string, masked?: { count: number }, maskLocalPaths = true, paths: PathsAre = "shown"): unknown {
  if (typeof value === "string") {
    if (key !== undefined && isCredentialKeyName(key) && credentialValueMustBeHidden(value)) {
      if (masked !== undefined && countAddedRedactionSpans(value, "[redacted]") > 0) {
        masked.count += 1;
      }
      return "[redacted]";
    }
    const next = redactVisibleTextWithCount(value, maskLocalPaths, paths);
    if (masked !== undefined) masked.count += next.maskedSpans;
    return next.text;
  }
  if (Array.isArray(value)) {
    // The key travels into the array so `"credentials": ["sk-…"]` is judged like a bare value.
    return value.map((item) => redactJsonValue(item, key, masked, maskLocalPaths, paths));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        redactJsonValue(entryValue, entryKey, masked, maskLocalPaths, paths)
      ])
    );
  }
  return value;
}

function safeTuiTextDetailed(value: string, maskLocalPaths = true, paths: PathsAre = "shown"): { readonly text: string; readonly maskedSpans: number } {
  const sanitized = sanitizeExternalTerminalText(value);
  const trimmed = sanitized.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const masked = { count: 0 };
      const jsonText = stringifyTerminalSafeJson(redactJsonValue(parsed, undefined, masked, maskLocalPaths, paths), sanitized.includes("\n") ? 2 : undefined);
      return { text: jsonText, maskedSpans: masked.count };
    } catch {
      // Non-JSON external text follows the normal free-text redaction path.
    }
  }
  return redactVisibleTextWithCount(sanitized, maskLocalPaths, paths);
}

/** Sanitize text that is expected to be user-visible, including successful external tool output. */
export function safeTuiText(value: string): string {
  return safeTuiTextDetailed(value).text;
}

/** {@link safeTuiText} for what leaves this screen, for a log, a report or another computer: paths are masked as well. */
export const safeReportText = (value: string): string => safeTuiTextDetailed(value, true, "masked").text;

function safeMessage(message: TuiMessage): TuiMessage {
  return { ...message, text: safeTuiText(message.text) };
}

function safeTool(tool: TuiTool): TuiTool {
  return {
    ...tool,
    ...(tool.detail !== undefined ? { detail: safeTuiText(tool.detail) } : {}),
    ...(tool.whole !== undefined ? { whole: safeTuiText(tool.whole) } : {}),
    ...(tool.output !== undefined ? { output: safeTuiText(tool.output) } : {}),
    ...(tool.executionTarget !== undefined ? { executionTarget: safeTuiText(tool.executionTarget) } : {}),
    // `raw` is already sanitized at the preview seam and is valid JSON, where safeTuiText is idempotent.
    ...(tool.raw !== undefined ? { raw: safeTuiText(tool.raw) } : {})
  };
}

const safeApprovalText = (value: string) => safeTuiTextDetailed(sanitizeApprovalText(value), false);

function safeApproval(request: TuiApprovalRequest): TuiApprovalRequest {
  // Approval prompts must mask credential values only, never target or home file paths.
  const command = safeApprovalText(request.command);
  const risk = safeApprovalText(request.risk);
  const factor = request.factor !== undefined ? safeApprovalText(request.factor) : undefined;
  const detail = request.detail !== undefined ? safeApprovalText(request.detail) : undefined;
  const kind = request.kind !== undefined ? safeApprovalText(request.kind) : undefined;
  const origin = request.origin !== undefined
    ? (request.decisionDisplay !== undefined
        ? redactVisibleTextWithCount(request.origin, false)
        : safeApprovalText(request.origin))
    : undefined;
  const executionTarget = request.executionTarget !== undefined ? safeApprovalText(request.executionTarget) : undefined;
  const standing = request.standing?.map(safeApprovalText);
  const maskedSpans =
    command.maskedSpans +
    risk.maskedSpans +
    (factor?.maskedSpans ?? 0) +
    (detail?.maskedSpans ?? 0) +
    (kind?.maskedSpans ?? 0) +
    (origin?.maskedSpans ?? 0) +
    (executionTarget?.maskedSpans ?? 0) +
    (standing ?? []).reduce((sum, line) => sum + line.maskedSpans, 0);
  const totalMaskedSpans = Math.max(request.maskedSpanCount ?? 0, maskedSpans);
  return {
    ...request,
    ...(hasHiddenApprovalText([request.command, request.origin, request.executionTarget, request.risk, request.factor, request.detail, request.kind, request.takeover?.loginUrl])
      || hasHiddenApprovalText(request.takeover?.loginUrl, true)
      ? { hasHiddenControlCharacters: true } : {}),
    ...(totalMaskedSpans > 0 ? { maskedSpanCount: totalMaskedSpans } : {}),
    command: command.text,
    risk: risk.text,
    ...(origin !== undefined ? { origin: origin.text } : {}),
    ...(executionTarget !== undefined ? { executionTarget: executionTarget.text } : {}),
    ...(standing !== undefined ? { standing: standing.map(({ text }) => text) } : {}),
    ...(factor !== undefined ? { factor: factor.text } : {}),
    // The card's body (an edit's diff, a server's context line) renders on screen too — it gets the
    // same escape stripping and secret/path redaction as the command above it.
    ...(detail !== undefined ? { detail: detail.text } : {}),
    ...(kind !== undefined ? { kind: kind.text } : {})
  };
}

function safeStatus<T extends object>(status: T): T {
  return {
    ...status,
    ...("statusLabel" in status && typeof status.statusLabel === "string" ? { statusLabel: safeTuiText(status.statusLabel) } : {})
  };
}

/**
 * Stateful streaming sanitizer for chunked terminal deltas.
 *
 * Provider streams deliver arbitrary byte/character boundaries, so an ANSI escape sequence such as
 * `\x1b[31m`, `\x1b[?1049l`, or `\x1b]0;title\x07` can arrive split across two `onStreamDelta`
 * chunks (`"\x1b"` followed by `"[31m"`). Stateless per-chunk sanitization strips the lone `\x1b`
 * and leaks the `[31m` / `]0;title` tail as literal screen garbage. This filter holds back any
 * incomplete trailing escape sequence (or trailing `\r` that may pair with `\n`) until the next
 * chunk completes it, with strict length bounds so an unterminated sequence never stalls output.
 */
const MAX_PENDING_CSI_LEN = 64;
const MAX_PENDING_STRING_SEQ_LEN = 256;

export interface StreamTerminalSanitizer {
  push(chunk: string): string;
  /** What to show when no piece has come for a while: a waiting end of up to three characters. A longer one keeps waiting. */
  pause(): string;
  flush(): string;
  reset(): void;
}

function incompleteEscapeTailStart(text: string): number {
  const n = text.length;
  if (n === 0) return n;

  // Check if the tail ends with a lone CR (could be first byte of a split CRLF).
  if (text.charCodeAt(n - 1) === 0x0d) {
    return n - 1;
  }

  // Scan back within our bounded escape window for the last ESC (0x1b) or C1 introducer (0x90/0x98/0x9b/0x9d-0x9f).
  const scanFloor = Math.max(0, n - MAX_PENDING_STRING_SEQ_LEN);
  let lastEsc = -1;
  for (let i = n - 1; i >= scanFloor; i -= 1) {
    const c = text.charCodeAt(i);
    if (c === 0x1b || c === 0x9b || c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f)) {
      lastEsc = i;
      break;
    }
  }
  if (lastEsc < 0) return n;

  const tail = text.slice(lastEsc);
  const first = tail.charCodeAt(0);

  // Lone ESC at end of chunk.
  if (first === 0x1b && tail.length === 1) return lastEsc;

  // CSI sequence: ESC [ or C1 0x9b followed by parameter/intermediate bytes without a final byte (@-~).
  if ((first === 0x1b && tail.charCodeAt(1) === 0x5b) || first === 0x9b) {
    const bodyStart = first === 0x1b ? 2 : 1;
    if (tail.length <= MAX_PENDING_CSI_LEN) {
      let complete = false;
      let valid = true;
      for (let i = bodyStart; i < tail.length; i += 1) {
        const b = tail.charCodeAt(i);
        if (b >= 0x40 && b <= 0x7e) { complete = true; break; }
        if (b < 0x20 || b > 0x3f) { valid = false; break; }
      }
      if (valid && !complete) return lastEsc;
    }
    return n;
  }

  // String sequences: OSC (ESC ] / 0x9d), DCS (ESC P / 0x90), SOS (ESC X / 0x98), PM (ESC ^ / 0x9e), APC (ESC _ / 0x9f).
  const isStringIntro = (first === 0x1b && (
    tail.charCodeAt(1) === 0x5d || tail.charCodeAt(1) === 0x50 ||
    tail.charCodeAt(1) === 0x58 || tail.charCodeAt(1) === 0x5e || tail.charCodeAt(1) === 0x5f
  )) || first === 0x90 || first === 0x98 || (first >= 0x9d && first <= 0x9f);
  if (isStringIntro) {
    if (tail.length < MAX_PENDING_STRING_SEQ_LEN) {
      const bodyStart = first === 0x1b ? 2 : 1;
      let terminated = false;
      for (let i = bodyStart; i < tail.length; i += 1) {
        const b = tail.charCodeAt(i);
        if (b === 0x07 || b === 0x9c) { terminated = true; break; }
        if (b === 0x1b && i + 1 < tail.length && tail.charCodeAt(i + 1) === 0x5c) { terminated = true; break; }
      }
      if (!terminated) return lastEsc;
    }
    return n;
  }

  // Short ESC with intermediate bytes (0x20-0x2f) awaiting final byte (0x30-0x7e).
  if (first === 0x1b && tail.length < 8) {
    let allIntermediate = true;
    for (let i = 1; i < tail.length; i += 1) {
      const b = tail.charCodeAt(i);
      if (b < 0x20 || b > 0x2f) { allIntermediate = false; break; }
    }
    if (allIntermediate) return lastEsc;
  }

  return n;
}

/** The end of a text that a pause let through. It is checked again with what follows it, and then not shown twice. */
function createShownEnd(): { show(end: string): string; rest(text: string): string; forget(): void } {
  let shown = "";
  return {
    show(end) {
      if (end === "") return "";
      const more = end.slice(shown.length);
      shown = end;
      return more;
    },
    rest(text) {
      if (shown.startsWith(text)) {
        shown = shown.slice(text.length);
        return "";
      }
      const more = text.startsWith(shown) ? text.slice(shown.length) : text;
      shown = "";
      return more;
    },
    forget() {
      shown = "";
    }
  };
}

export function createStreamTerminalSanitizer(): StreamTerminalSanitizer {
  let pending = "";
  const afterPause = createShownEnd();
  return {
    push(chunk: string): string {
      if (chunk.length === 0) return "";
      const combined = pending + chunk;
      const escCut = incompleteEscapeTailStart(combined);
      const secretCut = incompleteHeldSecretTailStart(combined, liveMaskedSecretValues());
      const cut = Math.min(escCut, secretCut);
      const ready = combined.slice(0, cut);
      pending = combined.slice(cut);
      return ready.length > 0 ? afterPause.rest(safeTuiText(ready)) : "";
    },
    pause(): string {
      // An escape sequence that has not arrived whole keeps waiting too.
      return pending.length > 3 || incompleteEscapeTailStart(pending) < pending.length ? "" : afterPause.show(pending);
    },
    flush(): string {
      if (pending.length === 0) return "";
      const tail = pending;
      pending = "";
      const rest = afterPause.rest(safeTuiText(tail));
      afterPause.forget();
      return rest;
    },
    reset(): void {
      pending = "";
      afterPause.forget();
    }
  };
}

/** After this long without a new piece, a short end that waited is shown: the model can pause for minutes, for example while it writes a tool call. */
const STREAM_PAUSE_MS = 250;

/** Wrap an event sink once so every controller-originated render path receives the same treatment. */
export function safeTuiHandlers(handlers: TuiEventHandlers): TuiEventHandlers {
  const streamSanitizer = createStreamTerminalSanitizer();
  const flushPendingStream = (): void => {
    const tail = streamSanitizer.flush();
    if (tail.length > 0) {
      handlers.onStreamDelta(tail);
    }
  };
  let pause: ReturnType<typeof setTimeout> | undefined;
  return {
    ...handlers,
    onMessage: (message) => {
      const disposition = message.liveStream ?? (message.role === "assistant" ? "discard" : "keep");
      if (disposition === "fold") {
        flushPendingStream();
      } else if (disposition === "discard") {
        streamSanitizer.reset();
      }
      handlers.onMessage(safeMessage(message));
    },
    onStreamDelta: (text) => {
      const safe = streamSanitizer.push(text);
      if (safe.length > 0) {
        handlers.onStreamDelta(safe);
      }
      clearTimeout(pause);
      pause = setTimeout(() => {
        const end = streamSanitizer.pause();
        if (end.length > 0) handlers.onStreamDelta(end);
      }, STREAM_PAUSE_MS);
      pause.unref();
    },
    onStreamEnd: () => {
      flushPendingStream();
      handlers.onStreamEnd();
    },
    onTool: (tool) => {
      flushPendingStream();
      handlers.onTool(safeTool(tool));
    },
    ...(handlers.onToolWriting === undefined ? {} : {
      onToolWriting: (writing) => handlers.onToolWriting!(
        writing?.file === undefined ? writing : { ...writing, file: safeTuiText(writing.file) }),
    }),
    onThinking: (thinking: TuiThinking) => handlers.onThinking({ ...thinking, text: safeTuiText(thinking.text) }),
    onStatus: (status) => handlers.onStatus(safeStatus(status)),
    onApproval: (request) => handlers.onApproval(safeApproval(request)), ...safeTeamHandlers(handlers),
    onExit: () => {
      streamSanitizer.reset();
      handlers.onExit();
    }
  };
}

/** `text` without the saved keys that this chat knows, as {@link safeTuiText} hides them in an answer; paths stay. */
export function withoutLiveSecretValues(text: string): string {
  return maskHeldSecretValues(text, liveMaskedSecretValues());
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { managedRefusalAdvice } from "../managed-settings.js";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { SocietyTree } from "../../society/contract.js";
import { withoutUnseenCharacters } from "../terminal-text-sanitizer.js";

/** The most characters of one text of a helper that are kept: a whole message. */
export const TEAM_TEXT_MAX = 32_000;
/** This many characters of a saved key, or more, are never shown, also when the text around them was cut. */
const KEY_PIECE_CHARS = 4;

/**
 * Text that a helper, a file or a page had a hand in, when it arrives. Every such text goes through here once: bounded
 * first, then without control and unseen characters, then without saved keys, then cut. A key is looked for in the whole
 * piece before it is cut, and a piece that core had cut before loses the part of a key it ends or begins with. Line breaks
 * stay; {@link teamRow} fits the text into a row of the screen.
 */
export function teamText(value: string): string {
  const keys = liveMaskedSecretValues();
  const bound = TEAM_TEXT_MAX + keys.reduce((longest, key) => Math.max(longest, key.length), 0);
  const clean = withoutUnseenCharacters(sanitizeExternalTerminalText(value.length > bound ? value.slice(0, bound) : value));
  return cutAt(withoutKeyPieces(redactVisibleTextWithCount(clean).text, keys).replaceAll("\t", "  ").trimEnd(), TEAM_TEXT_MAX);
}

function cutAt(text: string, chars: number): string {
  const cut = text.slice(0, chars);
  return cut.length < text.length && /[\ud800-\udbff]$/u.test(cut) ? cut.slice(0, -1) : cut;
}

/** What frames, choices and quotations on the screen are drawn with, and what stands for it inside a foreign row. */
const ROW_SIGNS: readonly (readonly [RegExp, string])[] = [
  [/[“”„‟«»"]/gu, "'"],
  [/[│┃║╎╏┆┇┊┋▏▕]/gu, "|"],
  [/[─━═╌╍┄┅┈┉]/gu, "-"],
  [/[▸▹►▻▶▷›❯❱»⏵]/gu, ">"],
  [/[\u2500-\u259f]/gu, "+"],
];

/** A text that {@link teamText} has cleaned, as one row: without line breaks and without the signs the screen itself draws with. */
export function teamRow(text: string, maxChars: number): string {
  const row = ROW_SIGNS.reduce((line, [sign, plain]) => line.replace(sign, plain), text).replace(/\s+/gu, " ").trim();
  return row.length <= maxChars ? row : `${cutAt(row, maxChars - 1).trimEnd()}…`;
}

/** `text` without the piece of a key at its beginning or its end, also when whoever cut it put a sign behind the cut. */
function withoutKeyPieces(text: string, keys: readonly string[]): string {
  const cut = ["…", "..."].find((sign) => text.endsWith(sign)) ?? "";
  if (cut === "") return withoutBareKeyPieces(text, keys);
  const before = text.slice(0, -cut.length).trimEnd();
  const shown = withoutBareKeyPieces(before, keys);
  return shown === before ? text : `${shown}${cut}`;
}

/** `text` without the pieces of keys beside each `…` in it: there a longer text was cut before anybody masked it. */
export function withoutPiecesAtCuts(text: string): string {
  if (!text.includes("…")) return text;
  const keys = liveMaskedSecretValues();
  return text.split("…").map((part) => withoutBareKeyPieces(part, keys)).join("…");
}

function withoutBareKeyPieces(text: string, keys: readonly string[]): string {
  let shown = text;
  for (const key of keys) {
    if (shown.length < KEY_PIECE_CHARS) return shown;
    if (key.includes(shown)) return "";
    for (let size = Math.min(key.length - 1, shown.length); size >= KEY_PIECE_CHARS; size -= 1) {
      if (!shown.endsWith(key.slice(0, size))) continue;
      shown = shown.slice(0, -size);
      break;
    }
    for (let size = Math.min(key.length - 1, shown.length); size >= KEY_PIECE_CHARS; size -= 1) {
      if (!shown.startsWith(key.slice(-size))) continue;
      shown = shown.slice(size);
      break;
    }
  }
  return shown;
}

/** The fields of a team event that are drawn. The others are ids and codes: they stay as they are, or a stop would reach the wrong helper. */
const DRAWN_TEAM_FIELDS = new Set(["role", "team", "squad", "objective", "task", "subtask", "text", "line", "summary", "detail", "note", "reason", "goal", "content"]);
/** Characters of a row of the live tree. */
const TREE_ROW_CHARS = 400;

function safeTeamEvent(event: SocietyBoardEvent): SocietyBoardEvent {
  if (event.metadata === undefined || event.metadata === null) return event;
  const metadata = Object.entries(event.metadata).map(([key, value]) => {
    if (typeof value !== "string" || !DRAWN_TEAM_FIELDS.has(key)) return [key, value];
    const shown = teamText(value);
    // A text that arrives in small pieces could show a key one piece under the other.
    return [key, event.kind === "agent.task.progress" && shown.length < KEY_PIECE_CHARS ? "" : shown];
  });
  return { ...event, metadata: Object.fromEntries(metadata) };
}

/** The tree of a team arrives about eight times a second with the same texts in it: each one is cleaned once. */
const TREE_TEXTS_KEPT = 20_000;

function safeTeamHandlers(handlers: TuiEventHandlers): Pick<TuiEventHandlers, "onSocietyBoardEvent" | "onSocietyTree" | "onTeamWatch"> {
  const cleaned = new Map<string, string>();
  const row = (text: string): string => {
    const known = cleaned.get(text);
    if (known !== undefined) return known;
    if (cleaned.size >= TREE_TEXTS_KEPT) cleaned.clear();
    const shown = teamRow(teamText(text), TREE_ROW_CHARS);
    cleaned.set(text, shown);
    return shown;
  };
  const safeTree = (tree: SocietyTree): SocietyTree => ({
    ...tree,
    nodes: new Map([...tree.nodes].map(([id, node]) => [id, {
      ...node,
      title: row(node.title),
      agents: node.agents.map((agent) => ({ ...agent, label: row(agent.label), ...(agent.activity !== undefined ? { activity: row(agent.activity) } : {}) })),
    }])),
    ...(tree.final !== undefined ? { final: teamText(tree.final) } : {}),
    ...(tree.messages !== undefined ? { messages: tree.messages.map((message) => ({ ...message, content: row(message.content) })) } : {}),
    ...(tree.unverified !== undefined ? { unverified: tree.unverified.map((answer) => ({ ...answer, reason: row(answer.reason) })) } : {}),
  });
  return {
    ...(handlers.onSocietyBoardEvent !== undefined ? { onSocietyBoardEvent: (event) => handlers.onSocietyBoardEvent?.(safeTeamEvent(event)) } : {}),
    ...(handlers.onTeamWatch !== undefined ? { onTeamWatch: (event) => handlers.onTeamWatch?.(safeTeamWatch(event)) } : {}),
    ...(handlers.onSocietyTree !== undefined ? { onSocietyTree: (tree) => handlers.onSocietyTree?.(tree === undefined ? undefined : safeTree(tree)) } : {}),
  };
}

/** What the run of a helper reports, with its texts cleaned; ids stay, they are only compared. */
function safeTeamWatch(event: TeamWatchEvent): TeamWatchEvent {
  if (event.kind === "forming" || event.kind === "forming-over" || event.kind === "tasks" || event.kind === "lane-turn") return event;
  if (event.kind === "lane") return { ...event, role: teamRow(teamText(event.role), TREE_ROW_CHARS), task: teamText(event.task) };
  if (event.kind === "lane-end") return { ...event, text: teamText(event.text) };
  if (event.kind === "usage") return { ...event, model: teamRow(teamText(event.model), TREE_ROW_CHARS), ...(event.of !== undefined ? { of: { ...event.of, task: teamText(event.of.task) } } : {}) };
  const of = { ...event.of, task: teamText(event.of.task) };
  if (event.kind === "result") return { ...event, of, text: teamText(event.text) };
  if (event.kind === "ask" || event.kind === "ask-end") {
    const asked = { ...event, of, question: teamText(event.question), context: teamText(event.context) };
    return asked.kind === "ask" ? asked : { ...asked, reply: teamText(asked.reply) };
  }
  // What a step is about arrives whole and is cut here, after the cleaning: a key that was cut before could not be found.
  const row = (text: string): string => teamRow(teamText(text), TREE_ROW_CHARS);
  const { doing, did, subject } = event.words;
  const step = { ...event, of, words: { doing: row(doing), did: row(did), subject: row(subject) }, ...(event.file !== undefined ? { file: row(event.file) } : {}) };
  return step.kind === "step" ? step : { ...step, output: teamText(step.output) };
}
import type { TeamWatchEvent } from "../../society/member-watch.js";
