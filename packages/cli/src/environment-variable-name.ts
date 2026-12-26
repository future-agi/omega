/**
 * Telling an environment variable NAME, or a path or id, from a secret VALUE pasted in its place.
 *
 * Several flags take the name of a variable that holds a credential (`--server-api-key-env`, `--api-key-env`,
 * `omega deploy --secret`, `omega first-run evidence --secret`). When someone passes the key itself, the refusal must
 * not print it back to the terminal or a CI log. Error messages show the argument only when it is shaped like a name.
 */

import { REDACTED_PLACEHOLDER, redactSecretsInText } from "@omega/core";
import { regExpExec, regExpReplace, regExpTest, regExpTester, splitLiteral } from "./own-fields.js";

/** Longer than any real variable name; also bounds the work below. */
const MAX_NAME_LENGTH = 128;

/** A run of this many letters and digits, mixing both, between underscores reads as generated, not as a word. */
const GENERATED_SEGMENT_LENGTH = 16;

/**
 * Whether `value` is shaped like an environment variable name and not like a secret value: letters, digits and
 * underscores, not starting with a digit, at most 128 characters; no known key shape (core's free-text redactor leaves
 * it unchanged, so `AKIA…` key ids are not names); and no generated-looking segment (16 or more characters between
 * underscores that mix letters and digits, as random tokens do and words do not).
 */
export function isEnvironmentVariableName(value: string): boolean {
  if (value.length === 0 || value.length > MAX_NAME_LENGTH || !regExpTest(/^[A-Za-z_][A-Za-z0-9_]*$/, value)) return false;
  if (redactSecretsInText(value) !== value) return false;
  return !splitLiteral(value, "_")
    // A literal separator, split without consulting String.prototype[Symbol.split].
    .some((segment) => segment.length >= GENERATED_SEGMENT_LENGTH && regExpTest(/[0-9]/, segment) && regExpTest(/[A-Za-z]/, segment));
}

/** Shown in an error message in place of an argument that is not shaped like a variable name. */
export const NOT_A_VARIABLE_NAME = "(the value given failed the variable-name checks, so it is not shown)";

/** `name` for an error message: itself when it is shaped like a variable name, otherwise {@link NOT_A_VARIABLE_NAME}. */
export function environmentVariableNameForMessage(name: string): string {
  return isEnvironmentVariableName(name) ? name : NOT_A_VARIABLE_NAME;
}

/** Whether `text` holds a known secret shape (a key, a token, credentials in a URL, `name=value` after a secret name). */
export function hasSecretShape(text: string): boolean {
  return redactSecretsInText(text) !== text;
}

/**
 * Whether `value` is one bare generated-looking token: 16 or more letters and digits, mixing both, with no separator
 * (no `/`, `.`, `_`, `-` or `:`), and not only hexadecimal digits. A base32 seed or a random key reads this way; a
 * path, an Omega id (`rel_…`, `trace_…`, `eval_…`), a UUID, a commit SHA or a hex OpenTelemetry trace id does not.
 */
export function looksLikeGeneratedToken(value: string): boolean {
  return regExpTest(/^[A-Za-z0-9]{16,}$/, value) && regExpTest(/[0-9]/, value) && regExpTest(/[A-Za-z]/, value) && !regExpTest(/^[0-9A-Fa-f]+$/, value);
}

/** Whether a ref (a path, or a run, trace or release id) must be refused unshown: a known secret shape, or one bare generated-looking token. */
export function looksLikeSecretArgument(value: string): boolean {
  return hasSecretShape(value) || looksLikeGeneratedToken(value.trim());
}

/**
 * Characters that join a run of letters and digits into a path or an id (`results/x.json`, `run_01H…`, `eval-2026…`).
 * A backslash is not one: `TOKEN\\n` (an escaped line ending copied with a value) must stay masked, so a Windows path in
 * free text may be masked more than needed, which hides it and never prints a token.
 */
const PATH_OR_ID_JOINERS = "/._-";

/**
 * Free `text` (a status, a summary, a parser's error message) with known secret shapes masked and every run of 16 or more
 * letters and digits that reads as generated ({@link looksLikeGeneratedToken}) replaced by `[redacted]`, unless a path or
 * id character (`/ . _ -`) with a letter or digit on its other side joins it to more of a path or id. So a token alone,
 * in brackets, braces or quotes, after `=` or `:`, before an ellipsis or an escaped `\\n`, is masked, and
 * `results/benchmark20261101.json` or `run_01HF8Z5K3Q9V7N2M4X6B8C0D1E` is left as it is. Masking more free text than
 * needed hides it; it never prints a token.
 */
export function maskSecretShapes(text: string): string {
  const masked = redactWithKnownValues(text);
  // A joiner counts only when a letter or digit is on its other side: `x/RUN`, `RUN.json`, `run_RUN`. A sentence's final
  // `.`, an ellipsis `RUN...` or a doubled `//` does not link the run to anything.
  const linked = (joiner: string, next: string): boolean => joiner !== "" && PATH_OR_ID_JOINERS.includes(joiner) && regExpTest(/^[A-Za-z0-9]$/, next);
  return regExpReplace(masked, /[A-Za-z0-9]{16,}/g, (run: string, offset: number) => {
    const end = offset + run.length;
    const joined = linked(offset > 0 ? masked.charAt(offset - 1) : "", offset > 1 ? masked.charAt(offset - 2) : "") || linked(masked.charAt(end), masked.charAt(end + 1));
    return !joined && looksLikeGeneratedToken(run) ? REDACTED_PLACEHOLDER : run;
  });
}

/**
 * Core's free-text redactor with this process's credential-named environment values as exact values:
 * those of 8 characters or more, read at each call (connect/credential-environment-values.ts,
 * the rule core's trace export uses). It reads no file: the bin's standard-error wrapper and error mask use it, so a
 * key held only in the connect store is masked there by its shape alone; see maskEchoedValue.
 */
export function redactWithKnownValues(text: string): string {
  const first = maskAsBoundary(text, false); const shaped = redactSecretsInText(first); return shaped === first ? shaped : markerRuleAfterShapes(shaped); // core's shapes can insert [redacted] right after a start the first pass kept (review R32S7-SEC-STDERR-POSTPASS-INSERTS-A-MARKER-AFTER-THE-FINAL-STREAM-CHECK)
}

import { currentHeldSecretValues, currentHeldStoreSecretValues, isHeldSecretAdmissionRefused } from "./connect/known-secret-values.js";

/**
 * {@link maskSecretShapes} for a value the user typed, echoed back on a refusal or "not found" line:
 * it also masks, by exact value, every key and OAuth token of 16 characters or more saved in the connect
 * store, read as the line is written and never before (connect/stored-secret-values.ts storedSecretValuesNow). So a key
 * saved only there, with no shape the redactor knows (a prefix-less hex key), is masked too. With no home to find the
 * store in the line is masked with the environment values and the shapes; a store not read whole masks candidate runs, and
 * nothing throws. A command that echoes nothing typed reads no store. It takes text only (never an object, which
 * would print as "[object Object]"); a JSON field uses {@link maskEchoedField}.
 */
export function maskEchoedValue(text: string): string {
  // Every spelling of the env values (passphrases included) and saved keys, as the output boundary masks; a typed value is complete, so a 1- or 2-character trailing start of one is kept (completeTextMasked).
  return completeTextMasked((part) => maskSecretShapes(maskAsBoundary(part, true)), text, ECHO_PREFIX_FLOOR);
}

/** Errors whose message says nothing was read: masked without reading the connect store. */
const NO_READ_REFUSALS = new WeakSet<object>();

/**
 * `error`, marked as a refusal whose message says nothing was read (first-run's `--secret=NAME` refusal, and the memory
 * commands' "no memory store at ...; nothing was read."). Wherever it is printed, it is masked with the environment
 * values and the shapes alone, so the claim stays true.
 */
export function noReadRefusal<T extends object>(error: T): T {
  NO_READ_REFUSALS.add(error);
  return error;
}

function isNoReadRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && NO_READ_REFUSALS.has(error);
}

/**
 * `text`, the message of `error`, as the bin prints a failed command's error: core's free-text
 * redactor with this process's credential-named environment values and every key or OAuth token of 16 characters or
 * more saved in the connect store as exact values. The store is read here, only for an error that is being printed, so
 * a throw that is caught and handled reads nothing. A {@link noReadRefusal} is masked with the environment values alone.
 */
export function maskPrintedError(error: unknown, text: string): string {
  if (isNoReadRefusal(error)) return redactWithKnownValues(text);
  // As the output boundary masks: every spelling, overlaps merged, a store not read whole failing closed.
  return redactSecretsInText(maskAsBoundary(text, true));
}

/**
 * Text taken from a caught `error` (its message, or a line or field built from it) where a command prints it or puts it
 * in its output: {@link maskEchoedValue}, which reads the connect store as the text is made.
 * For a {@link noReadRefusal}, {@link maskSecretShapes} alone, which reads nothing.
 */
export function maskCaughtErrorText(error: unknown, text: string): string {
  return isNoReadRefusal(error) ? maskSecretShapes(text) : maskEchoedValue(text);
}

/**
 * {@link maskEchoedValue} for a value a template literal prints on a refusal or failure line: `String(value)`,
 * which is what `${value}` printed, masked. Use {@link maskEchoedField} for a JSON field, which keeps its type.
 */
export function maskEchoedSpan(value: unknown): string {
  return maskEchoedValue(String(value));
}

/**
 * {@link maskEchoedValue} for a string field of JSON output (an id or path a lookup did not find): `null` and `undefined`
 * stay as they are, so the field is still null or left out, and a string is masked.
 */
export function maskEchoedField(value: string): string;
export function maskEchoedField(value: string | undefined): string | undefined;
export function maskEchoedField(value: string | null): string | null;
export function maskEchoedField(value: string | null | undefined): string | null | undefined;
export function maskEchoedField(value: string | null | undefined): string | null | undefined {
  return value === undefined || value === null ? value : maskEchoedValue(value);
}

/**
 * `text` with every key saved in the connect store (16+ characters) and every credential-named environment value (8+)
 * replaced by `[redacted]`, by exact value in its raw, JSON-escaped and percent-encoded spellings. No shape
 * rule and no generated-run rule runs, so ids, paths and JSON stay as they were unless they hold one of those values:
 * for text that is saved (a receipt) or parsed (JSON output). Reads the store now (bounded; never throws).
 */
export function maskKnownSecretValues(text: string): string {
  return maskAsBoundary(text, true);
}

/** {@link maskKnownSecretValues} on every string leaf of a JSON value; keys are masked, kept (left to the JSON boundary) or refused. */
export function maskKnownSecretValuesInJson<T>(value: T, keys: "mask" | "keep" | "refuse" = "mask", from: JsonText = "field"): T {
  const masker = jsonMasker(from); const mask = masker?.text;
  if (masker === undefined || mask === undefined) return value;
  const walk = (raw: unknown, name?: string): unknown => { // the value as JSON.stringify sees it: toJSON first (a Date, a URL), as core's renderer does
    const item = raw !== null && typeof raw === "object" && typeof (raw as { toJSON?: unknown }).toJSON === "function" ? (raw as { toJSON: () => unknown }).toJSON() : raw;
    if (typeof item === "string") return mask(item, name); if (Array.isArray(item)) return item.map((entry) => walk(entry, name));
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [keys === "mask" ? mask(key) : keys === "keep" || mask(key) === key ? key : refuseProtectedJsonKey(), walk(entry, key)]));
    }
    return typeof item === "number" && keys !== "keep" && masker.holdsWhole(JSON.stringify(item)) ? REDACTED_PLACEHOLDER : item; // a number whose JSON text holds a known value: the quoted placeholder, never bare (review R32S7-OPS-A2A-NUMERIC-TRACE-VALUES-BYPASS-KNOWN-VALUE-PROTECTION; "keep" leaves it to the JSON boundary)
  };
  return walk(value) as T;
}

/** The stored keys' and credential-named environment values' spellings ({@link outputSpellingsOf}), 8+ characters, longest first. */
export function knownSecretValueSpellings(): string[] {
  const spellings = new Set<string>();
  for (const value of [...storedSecretValuesNow(), ...credentialEnvironmentValues()]) if (value.length >= 8) for (const spelling of outputSpellingsOf(value)) spellings.add(spelling); // the credential's floor, not each spelling's (review R32S13-*-FLOOR)
  return [...spellings].sort((a, b) => b.length - a.length);
}

/**
 * Every spelling of `value` that output can show: raw; JSON-escaped once, twice and three times (a JSON
 * document carried as a string inside another, as a receipt, a journal entry or a --json answer embeds a tool's JSON
 * output), stopping when escaping no longer changes it; and percent-encoded with upper-case and with lower-case hex.
 * One definition with what core masks in model requests and server records (core secretValueSpellingsOf).
 * Declared: a value percent-encoded with upper- and lower-case escapes mixed is none of these (core's exact-value
 * maskers match those; this list feeds the streaming output masker, which matches exact spellings).
 */
export function outputSpellingsOf(value: string): string[] {
  const forms = whitespaceForms(value); if (forms.length > 1) return [...new Set(forms.flatMap((form) => spelledForms(form)))]; // a value holding whitespace also in the forms display normalization makes of it (review R32S12-*-TRIM/NORMALIZATION-*)
  return secretValueSpellingsOf(value);
}

/**
 * What a printed error must not show (fw107b r25/r26, reviews R25-BIN-ERROR-BYPASSES-PROTECTED-SPELLINGS,
 * R25-HEAD-BIN-ERROR-DROPS-UNREADABLE-STORE-FALLBACK): every output spelling ({@link outputSpellingsOf}) of the
 * credential-named environment values, passphrases included (as the output boundary takes them), and, unless `error` is
 * a {@link noReadRefusal}, of the keys saved in the connect store, read now (as {@link maskPrintedError} reads them for an
 * error being printed) with whether the store could not be read whole (`unreadable`, and why), so the caller fails
 * closed on candidate runs as the output boundary does. A no-read refusal reads nothing (B10).
 */
export function printedErrorSecrets(error: unknown): { readonly spellings: string[]; readonly unreadable: boolean; readonly reason?: StoredSecretValuesUnreadableReason; readonly store?: SecretStoreName } {
  const environment = credentialEnvironmentValues(process.env, true);
  const found = isNoReadRefusal(error) ? { values: [] as readonly string[], unreadable: false } : readStoredSecretValues();
  const spellings = [...new Set([...environment, ...found.values].flatMap((value) => outputSpellingsOf(value)))];
  return { spellings, unreadable: found.unreadable, ...("reason" in found && found.reason !== undefined ? { reason: found.reason, ...(found.store !== undefined ? { store: found.store } : {}) } : {}) };
}

/**
 * A masker for source-side text with the output boundary's policy (fw107b r29, reviews
 * R28-HEAD-SOURCE-PREPASS-LONGEST-FIRST-STILL-SPLITS-OVERLAPPING-CREDENTIALS and -PROTECTED-POLICY-REMAINS-NARROWER-THAN-BOUNDARY):
 * one OutputMaskStream over the ORIGINAL text, with every output spelling of the credential-named environment values,
 * passphrases included, and, with `store`, of the keys saved in the connect store (one bounded read now); a store not
 * read whole fails closed on candidate runs. Overlapping occurrences are merged and replaced whole, a percent spelling
 * matches in either case of its escapes, and a held start at the end is replaced, so no weaker pass can split a protected
 * spelling before the boundary sees it. A masker that cannot finish gives [redacted] (a closed failure). Undefined when
 * there is nothing to mask with.
 */
function boundaryMasker(store: boolean, onScreen = false, without?: ReadonlySet<string>): ((text: string) => string) | undefined {
  const environment = shownEnvironmentValues(credentialEnvironmentValues(process.env, true), onScreen);
  const found = store ? storeForSourceMasking() : { values: [] as readonly string[], unreadable: false, spellings: [] as readonly string[] }; // through the boundary's read when installed
  const spellings = [...new Set([...[...environment, ...found.values].flatMap((value) => outputSpellingsOf(value)).map(asLatin1Bytes), ...found.spellings])].filter((spelling) => without?.has(spelling) !== true);
  if (spellings.length === 0 && !found.unreadable) return undefined;
  let written: readonly string[] | undefined;
  return (raw: string): string => {
    try {
      const text = isPrintableAsciiOnly(raw) && !raw.includes("\\") ? raw : acrossHidden(raw, written ??= spellings.map((spelling) => Buffer.from(spelling, "latin1").toString("utf8")));
      const mask = new OutputMaskStream({ always: spellings, triggers: [], gated: () => [], gatedFailClosed: () => found.unreadable, placeholder: REDACTED_PLACEHOLDER });
      const out = mask.push(asLatin1Bytes(text)) + mask.flush();
      return mask.failure !== undefined ? REDACTED_PLACEHOLDER : Buffer.from(out, "latin1").toString("utf8");
    } catch {
      reportOutputMaskError();
      return REDACTED_PLACEHOLDER;
    }
  };
}

/** `text` through {@link boundaryMasker} (unchanged when there is nothing to mask with). */
function maskAsBoundary(text: string, store: boolean, onScreen = false): string {
  return boundaryMasker(store, onScreen)?.(text) ?? text;
}

/** A string's UTF-8 bytes, one character each (the form the output masker works in). */
function asLatin1Bytes(text: string): string {
  return Buffer.from(text, "utf8").toString("latin1");
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { STORED_VALUE_FLOOR, readStoredSecretValues, storedSecretValuesNow, type SecretStoreName, type StoredSecretValuesRead, type StoredSecretValuesUnreadableReason } from "./connect/stored-secret-values.js"; import { credentialEnvironmentValues } from "./connect/credential-environment-values.js";
import { OutputMaskStream, hasCandidateRun, peekSharedStore, readSharedStore, reportOutputMaskError, reportStoreUnreadable } from "./output-mask-stream.js";
import { secretValueSpellingsOf } from "@omega/core";

/**
 * A JSON key that holds a saved key or credential value, where keys are refused (fw107b r32, review R31-SEC-A2A-KEY-PREPASS):
 * renaming the key would change the document's schema and the field names other redaction judges, so nothing is written.
 */
function refuseProtectedJsonKey(): never {
  throw new Error("omega: not written: a JSON key in this output may contain a saved key or credential value, or could not be checked for one. The error is about the output only: the operation may already have completed, so check before running it again.");
}

/**
 * `text` cut to `max` characters for display or a saved preview, and masked as cut:
 * a cut can end inside a credential, leaving its start with nothing after it for
 * the output boundary to recognise. So the cut text goes through the output boundary's own matcher, ended there: every
 * spelling of the credential-named environment values, and of the saved keys when the text holds a candidate run (the
 * boundary's read rule; a store not read whole fails closed on candidate runs); a protected start left at the cut end is
 * replaced, as at the end of a stream. Text of at most `max` characters is returned as it is.
 */
export function cutMasked(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never between the halves of a surrogate pair: a lone half would become U+FFFD before matching and hide the start
  // that precedes it (review R32-*-SURROGATE-SPLIT); the cut moves back before the pair.
  let cut = Math.max(0, max);
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
  return maskCutText(text.slice(0, cut));
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * `text` masked whole as {@link maskCutText} masks a cut, for a producer that normalizes it (whitespace collapsed,
 * trimmed) before cutting: masking first keeps a registered value that holds whitespace recognisable (review
 * R32-SEC-NORMALIZATION-PRECEDES-BARE-CUT-PROTECTION). Same read scope.
 */
export function maskForDisplay(text: string): string {
  return maskCutText(text);
}

/** {@link cutMasked}'s matcher: the text as the end of a stream (see there). */
export function maskCutText(text: string): string {
  try {
    return cutTextMasker(text).mask(text);
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/**
 * {@link maskCutText}'s matcher, with the read scope decided once on `scope`: every output spelling of the
 * credential-named environment values always; the saved keys when `scope` holds a candidate run (through the output
 * boundary's own read when installed, else a private read), otherwise only those the boundary has already loaded (no
 * read). `mask` runs one OutputMaskStream over a text as the end of a stream; `spellings` gives the registered spellings
 * that matcher protects (as text, not output bytes). Both throw on a masker error (the caller fails closed).
 */
function cutTextMasker(scope: string, remembered: readonly string[] = [], environmentValues?: readonly string[] | PreparedDisplayEnvironment): { readonly mask: (text: string) => string; readonly spellings: () => readonly string[] } {
  const prepared = isPreparedDisplayEnvironment(environmentValues) ? environmentValues : undefined; // prepared: read and spelled once by displayTextMasker
  // The saved keys are read only when the text holds a candidate run:
  // decided here, so the stream's end-of-stream rule (which
  // reads for any trailing run) never adds a read; otherwise its gated set is empty and nothing is read.
  const readable = hasCandidateRun(asLatin1Bytes(scope));
  let found: StoredSecretValuesRead | undefined;
  const store = (): StoredSecretValuesRead => {
    if (found === undefined) {
      found = readStoredSecretValues();
      if (found.unreadable) reportStoreUnreadable(found.reason, found.store);
    }
    return found;
  };
  // With the output boundary installed, its own read is used (one read, shared with both streams, which then take the
  // keys up: review R32S2-OPS-SOURCE-CUT-CONSUMES-THE-BOUNDARY-WARMING-TRIGGER); otherwise a private read.
  const shared = (): { readonly spellings: readonly string[]; readonly unreadable: boolean } => {
    const boundary = readSharedStore();
    if (boundary !== undefined) return boundary;
    const own = store();
    return { spellings: [...new Set(own.values.flatMap((value) => outputSpellingsOf(value)))].map(asLatin1Bytes), unreadable: own.unreadable };
  };
  // Without its own authorization to read, the keys the boundary has already loaded are still used (no read).
  const loaded = readable ? undefined : peekSharedStore();
  const always = prepared !== undefined && remembered.length === 0 && loaded === undefined ? prepared.spellingsBytes : [...new Set([...(isPreparedDisplayEnvironment(environmentValues) ? environmentValues.spellingsBytes : (environmentValues ?? credentialEnvironmentValues(process.env, true)).flatMap((value) => outputSpellingsOf(value)).map(asLatin1Bytes)), ...remembered.filter((value) => typeof value === "string" && value !== "").flatMap((value) => outputSpellingsOf(value)).map(asLatin1Bytes), ...(loaded?.spellings ?? [])])];
  const mask = (text: string): string => { if (!readable && always.length === 0 && isPrintableAsciiOnly(text)) return text;
    const stream = new OutputMaskStream({
      always,
      triggers: [],
      candidateRuns: readable,
      gated: () => (readable ? shared().spellings : []),
      gatedFailClosed: () => (readable ? shared().unreadable : false),
      placeholder: REDACTED_PLACEHOLDER
    });
    const out = stream.push(asLatin1Bytes(text)) + stream.flush();
    return stream.failure !== undefined ? REDACTED_PLACEHOLDER : Buffer.from(out, "latin1").toString("utf8");
  };
  const spellings = (): readonly string[] =>
    !readable && always === prepared?.spellingsBytes ? prepared.spellingsUtf8 : [...new Set([...always, ...(readable ? shared().spellings : [])])].map((spelling) => Buffer.from(spelling, "latin1").toString("utf8"));
  return { mask, spellings };
}

/**
 * `text` masked WHOLE for registered values ({@link cutTextMasker}, read scope decided on the whole text) and only then
 * cut, the cut text masked again as the end of a stream, and a trailing fragment of `prefixMin` or more characters that
 * is a start of a registered spelling dropped ({@link withoutStartOf}). The masked text is cut where `text`'s first `max`
 * characters end once masked (never between a surrogate pair's halves), so it keeps what a cut of `text` at `max` keeps,
 * masked; it can be longer than `max` when the placeholder is longer than what it replaces. Masking first means a
 * registered value the cut ends inside is already the placeholder, so no start of it is left, however short (
 * fi-security ruling); the fragment drop covers a value whose tail was lost before this text was made. A masker error
 * gives the placeholder (a closed failure, reported).
 */
export function maskWholeThenCut(text: string, max: number, prefixMin: number, remembered: readonly string[] = []): string {
  try {
    const masker = cutTextMasker(text, remembered);
    const whole = masker.mask(text);
    let cut = Math.max(0, Math.min(max, text.length));
    if (cut > 0 && cut < text.length && isHighSurrogate(text.charCodeAt(cut - 1))) cut -= 1;
    // environment-variable-name.ts:386: not shown; only its masked length is used, to place the cut in `whole` (:390).
    let end = Math.min(whole.length, masker.mask(text.slice(0, cut)).length);
    if (end > 0 && end < whole.length && isHighSurrogate(whole.charCodeAt(end - 1))) end -= 1;
    // environment-variable-name.ts:390: cuts `whole`, the text already masked whole for registered values (:382), so a
    // registered value the cut ends inside is the placeholder by now; the cut text is masked again as a stream's end.
    const shown = end < whole.length ? masker.mask(whole.slice(0, end)) : whole;
    return withoutStartOf(shown, masker.spellings(), prefixMin);
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/**
 * `text` (whose end may be a cut made before it got here, such as a read cap) without a trailing fragment of `prefixMin`
 * or more characters that is a start of a registered spelling, in {@link maskCutText}'s read scope decided on `text`.
 * Masks nothing else: mask the text whole first ({@link maskCutText}). A masker error gives the placeholder (reported).
 */
export function withoutRegisteredStartOf(text: string, prefixMin: number): string {
  try {
    return withoutStartOf(text, cutTextMasker(text).spellings(), prefixMin);
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/**
 * `text` without its longest trailing fragment of `prefixMin` or more characters that is a start (or the whole) of one
 * of `spellings`: a value cut there leaves only its start, which no whole-value match can find.
 */
function withoutStartOf(text: string, spellings: readonly string[], prefixMin: number): string {
  const min = Math.max(1, prefixMin);
  let drop = 0;
  for (const spelling of spellings) {
    if (spelling.length < min) continue;
    const first = spelling.charCodeAt(0);
    for (let from = Math.max(0, text.length - spelling.length); from <= text.length - min; from += 1) {
      if (text.length - from <= drop) break;
      if (text.charCodeAt(from) === first && spelling.startsWith(text.slice(from))) {
        drop = text.length - from;
        break;
      }
    }
  }
  // environment-variable-name.ts:431: drops a registered start from the end; what is kept is the text before it.
  return drop === 0 ? text : text.slice(0, text.length - drop);
}

/**
 * A capture cut short at its cap (a child's output kept up to a limit), masked as cut: a lone high surrogate left at the
 * cut is dropped first, so the start before it stays recognisable (review R32S2-*-CAP-STILL-SPLITS-SURROGATES); then as
 * {@link maskCutText}.
 */
export function maskCapturedCut(text: string): string {
  const end = text.length > 0 && isHighSurrogate(text.charCodeAt(text.length - 1)) ? text.length - 1 : text.length;
  return maskCutText(text.slice(0, end));
}

/**
 * The saved keys for a source-side masker that is allowed to read them (fw107b r32, review R32S3-OPS-A2A-KEEP-CAN-PRINT-A-
 * SAVED-KEY-FROM-A-COLD-BOUNDARY): through the output boundary's own read when a boundary is installed (one read; both
 * streams then take the keys up, so a key kept in JSON meets a warm boundary), else a read of its own (an unusable store
 * reported once). Spellings from the boundary are already in output bytes; values from a private read are not.
 */
function storeForSourceMasking(): { readonly values: readonly string[]; readonly unreadable: boolean; readonly spellings: readonly string[] } {
  const boundary = readSharedStore();
  if (boundary !== undefined) return { values: [], unreadable: boundary.unreadable, spellings: boundary.spellings };
  const found = readStoredSecretValues();
  if (found.unreadable) reportStoreUnreadable(found.reason, found.store);
  return { values: found.values, unreadable: found.unreadable, spellings: [] };
}

/**
 * The output masker again, over text core's shape redactor changed (fw107b r32 round 7, review
 * R32S7-SEC-STDERR-POSTPASS-INSERTS-A-MARKER-AFTER-THE-FINAL-STREAM-CHECK): a [redacted] it inserted is a marker head, so a
 * protected start of 4+ bytes it left right before one is replaced, as the boundary replaces one. Credential-named
 * environment values, and the saved keys only as the active output boundary has already loaded them (peekSharedStore: no
 * read). A masker that cannot finish gives [redacted] (a closed failure, reported).
 */
function markerRuleAfterShapes(text: string): string {
  const loaded = peekSharedStore(false); // never a read here, not even a refresh: no-read paths stay no-read (review R32S8-*-SHAPE-POSTPASS-*)
  const spellings = [...new Set([...credentialEnvironmentValues(process.env, true).flatMap((value) => outputSpellingsOf(value)).map(asLatin1Bytes), ...(loaded?.spellings ?? [])])];
  if (spellings.length === 0) return text;
  try {
    const mask = new OutputMaskStream({ always: spellings, triggers: [], gated: () => [], gatedFailClosed: () => loaded?.unreadable ?? false, placeholder: REDACTED_PLACEHOLDER });
    const out = mask.push(asLatin1Bytes(text)) + mask.flush();
    return mask.failure !== undefined ? REDACTED_PLACEHOLDER : Buffer.from(out, "latin1").toString("utf8");
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/**
 * A serialized JSON document (a saved trace), masked last, over the exact text that is written (fw107b r32 round 8, review
 * R32S8-SEC-A2A-TRACE-LACKS-FINAL-RENDERED-OUTPUT-PROTECTION): core's rendering can insert a marker after a registered start,
 * and serialization can join a spelling across key and value syntax. The output masker in JSON mode, with the same spellings
 * the source pass uses (credential-named environment values; saved keys through the boundary's read, or one bounded read
 * outside it): a replacement wholly inside a string, or a whole number token, is written; any other match, or a masker that
 * cannot finish, refuses the document (nothing is written).
 */
export function maskJsonDocumentText(text: string): string {
  const found = storeForSourceMasking();
  const spellings = [...new Set([...[...credentialEnvironmentValues(process.env, true), ...found.values].flatMap((value) => outputSpellingsOf(value)).map(asLatin1Bytes), ...found.spellings])];
  if (spellings.length === 0 && !found.unreadable) return text;
  let out = "";
  let failed = false;
  try {
    const mask = new OutputMaskStream({ always: spellings, triggers: [], gated: () => [], gatedFailClosed: () => found.unreadable, placeholder: REDACTED_PLACEHOLDER, jsonMode: true });
    out = mask.push(asLatin1Bytes(text)) + mask.flush();
    failed = mask.failure !== undefined;
  } catch {
    reportOutputMaskError();
    failed = true;
  }
  if (failed) refuseUnmaskableJson();
  return Buffer.from(out, "latin1").toString("utf8");
}

/** A JSON document holding a saved key or credential value that cannot be masked in place: nothing is written (fixed words). */
function refuseUnmaskableJson(): never {
  throw new Error("omega: not written: this output may contain a saved key or credential value that could not be masked safely in its JSON, or could not be checked for one. The error is about the output only: the operation may already have completed, so check before running it again.");
}

/**
 * A value that holds whitespace, with the forms producers' display normalization makes of it (fw107b r32 round 12, reviews
 * R32S12-SEC-OS-NORMALIZATION-BEFORE-TRUNCATION-RELEASES-A-REGISTERED-START, R32S12-OPS-PLUGIN-SPAWN-PREVIEW-TRIM-RELEASES-A-
 * REGISTERED-START, R32S12-OPS-ELASTIC-UNIT-TRIM-RELEASES-A-REGISTERED-START; the society/verifier/chat-plan cases of rounds
 * 10-11): trimmed, each whitespace character a space, runs of whitespace one space, and each of those trimmed. Every form is
 * then spelled (raw, JSON-escaped, percent-encoded) and protected, so a producer that trims or normalizes whitespace before
 * the output boundary sees the text cannot leave a registered start that the boundary no longer recognises. Only whole
 * normalized values are added, never their pieces, and only forms of 4 UTF-8 bytes or more (the disclosure bar). A value
 * without whitespace that the terminal sanitizer leaves unchanged is its only form.
 */
function whitespaceForms(value: string): string[] {
  const sanitized = sanitizedTerminalText(value); // the shared sanitizer's result in one linear pass (review R32S14-*-SANITIZER-*-QUADRATIC*)
  if (!regExpTest(/\s/u, value) && sanitized === value) return [value];
  const forms = new Set<string>([value]);
  // Also the terminal sanitizer's output (it deletes escape sequences, lone CRs and other controls rather than spacing
  // them: review R32S13-*-OS-CR-DELETION / TERMINAL-SANITIZATION-DELETES-WHITESPACE), and each of its whitespace forms.
  // Derived forms are protected down to 4 bytes (the disclosure bar), whatever the original's length was (review
  // R32S13-*-NORMALIZED-FORM-FLOOR / NORMALIZED-FORMS-DROP-SHORT-PROTECTED-STARTS); the original keeps its own admission.
  for (const base of new Set([value, sanitized])) {
    const spaced = regExpReplace(base, /\s/gu, " ");
    const collapsed = regExpReplace(base, /\s+/gu, " ");
    for (const form of [base, base.trim(), spaced, spaced.trim(), collapsed, collapsed.trim()]) if (Buffer.byteLength(form, "utf8") >= 4) forms.add(form); // bytes, as the boundary sees them, not UTF-16 units (review R32S14-*-NORMALIZED-*-FLOOR-COUNTS-UTF16-*)
  }
  return [...forms];
}

/**
 * {@link outputSpellingsOf}'s spellings of one form: raw, JSON-escaped up to three times, percent-encoded in either hex case.
 * Also the command line's read triggers (cli-main typedEchoSegments): encodings only, never normalized forms, so a long
 * argument cannot become a short trigger (review R32S14-*-SHORT-ARGV-READ-TRIGGERS / NORMALIZED-ARGV-FORMS-BYPASS-*).
 */
export function spelledForms(value: string): string[] {
  return secretValueSpellingsOf(value); // fw121: one encoding definition, core's (raw, JSON-escaped x3, percent in either hex case)
}

/**
 * The result of chat/terminal-text-sanitizer.ts sanitizeExternalTerminalText, computed in one linear pass (review
 * R32S14-SEC-SANITIZER-SPELLING-PREPASS-IS-QUADRATIC-AND-UNMETERED / R32S14-OPS-SANITIZER-ADDS-QUADRATIC-UNMETERED-PATTERN-
 * REGISTRATION). The shared sanitizer's lazy string-sequence search scans the rest of the text again from every
 * unterminated introducer, which is quadratic in a value that repeats them, and spellings are prepared before any work
 * meter exists. Same three steps: CR LF to LF; escape sequences removed leftmost first (a string sequence, OSC/DCS/SOS/
 * PM/APC, up to the first BEL, ESC \ or ST after its introducer; then CSI; then a two-character ESC sequence); then the
 * unsafe characters. The first terminator at or after each position is found once, from the right, so no position is
 * scanned twice. A differential test (echo-boundary-mask.test.ts) pins it to the shared sanitizer.
 */
export function sanitizedTerminalText(text: string): string {
  if (text.length === 0 || !regExpTest(TERMINAL_UNSAFE_CHARACTER, text)) return text;
  const s = regExpReplace(text, /\r\n/g, "\n");
  const n = s.length;
  const terminatorEnd = new Int32Array(n + 1).fill(-1); // [i]: the end of the first BEL, ESC \ or ST starting at or after i
  for (let i = n - 1; i >= 0; i -= 1) {
    const c = s.charCodeAt(i);
    terminatorEnd[i] = c === 0x07 || c === 0x9c ? i + 1 : c === 0x1b && s.charCodeAt(i + 1) === 0x5c ? i + 2 : terminatorEnd[i + 1]!;
  }
  let out = "";
  let kept = 0;
  let i = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    const d = i + 1 < n ? s.charCodeAt(i + 1) : -1;
    let end = -1;
    const introducer = c === 0x1b && (d === 0x5d || d === 0x50 || d === 0x58 || d === 0x5e || d === 0x5f) ? 2 : c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f) ? 1 : 0;
    if (introducer > 0) end = terminatorEnd[i + introducer]!;
    if (end === -1 && ((c === 0x1b && d === 0x5b) || c === 0x9b)) {
      let j = i + (c === 0x9b ? 1 : 2);
      while (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j += 1;
      while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j += 1;
      if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) end = j + 1;
    }
    if (end === -1 && c === 0x1b) {
      let j = i + 1;
      while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j += 1;
      if (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x7e) end = j + 1;
    }
    if (end === -1) {
      i += 1;
      continue;
    }
    out += s.slice(kept, i);
    i = end;
    kept = end;
  }
  out += s.slice(kept);
  return regExpReplace(out, TERMINAL_UNSAFE_CHARACTERS, "");
}
/** The shared sanitizer's character classes (C0 except LF and TAB, DEL, C1, Unicode separators, bidi controls). */
const TERMINAL_UNSAFE_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const TERMINAL_UNSAFE_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

/**
 * Known issue #80: an evidence document's sha256 digest, taken over the document as it is printed. The CLI masks
 * credential values in what it writes (maskJsonDocumentText, and the output boundary with the same values), so a
 * digest taken before masking would make the printed file read as edited. Masks first, then records the digest;
 * masking the result again changes nothing. Call it last, on the value that is written.
 */
export function withMaskedEvidenceIntegrity<T>(value: T): T {
  const text = JSON.stringify(value);
  if (text === undefined) {
    return withOmegaEvidenceIntegrity(value);
  }
  const masked = maskJsonDocumentText(text);
  return withOmegaEvidenceIntegrity(masked === text ? value : JSON.parse(masked) as T);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";

/**
 * Characters a terminal or a JSON reader shows as nothing, deletes, or uses to move or reorder text (r5, fi-security
 * ADDENDUM-4 R1/R2): every C0 control (tab and newline are kept only when the caller's output keeps them; a carriage
 * return becomes a newline there), DEL, C1, soft hyphen, combining grapheme joiner, Arabic letter mark, Hangul fillers,
 * Khmer and Mongolian invisible marks, zero-width and direction marks, line and paragraph separators, bidi embeddings,
 * overrides and isolates, invisible operators, variation selectors, BOM, interlinear annotation marks and tag characters.
 */
const DISPLAY_INVISIBLE_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
/** The tabs and newlines a display normalization keeps when its output keeps them; a value may be split by them. */
const DISPLAY_KEPT_BREAKS = /[\t\n]/gu;
/** Tab, deleted unless the output keeps it. */
const DISPLAY_TAB = /\t/gu;
/** Newline, deleted unless the output keeps it. */
const DISPLAY_NEWLINE = /\n/gu;
/** CRLF or a lone CR: a newline where the output keeps newlines. */
const DISPLAY_CARRIAGE_RETURN = /\r\n?/gu;
/** A CSI left unfinished at the very end (a read cap cut inside it): kept only for a caller whose read was capped (keepPartialEscape: token-error-body.ts's cut-tail drop), deleted otherwise; it holds no letters. */
const DISPLAY_TRAILING_PARTIAL_CSI = /\u001b(?:\[[0-?]*[ -/]*)?$/u;

/** `text` without its whole ANSI escape sequences (CSI such as SGR, OSC, DCS/SOS/PM/APC strings, their C1 introducers, two-character escapes; an unterminated string to the end): each is deleted whole, so neither its body shows nor a value it interleaves stays split. */
function stripAnsiSequences(text: string): string {
  const isStringIntroducer = (code: number): number => {
    if (code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f)) return 1;
    return code === 0x1b && [0x5d, 0x50, 0x58, 0x5e, 0x5f].includes(text.charCodeAt(index + 1)) ? 2 : 0;
  };
  const isCsiParameter = (code: number): boolean => code >= 0x30 && code <= 0x3f;
  const isCsiIntermediate = (code: number): boolean => code >= 0x20 && code <= 0x2f;
  const isCsiFinal = (code: number): boolean => code >= 0x40 && code <= 0x7e;
  const isEscapeFinal = (code: number): boolean => (code >= 0x40 && code <= 0x5a) || (code >= 0x5c && code <= 0x5f);
  const isC1StringIntroducer = (code: number): boolean => code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f);
  const isStringEnd = (code: number): boolean => code === 0x07 || code === 0x9c;
  let output = "";
  let kept = 0;
  let index = 0;
  let failedUntil = -1;
  const removeThrough = (end: number): void => {
    output += text.slice(kept, index);
    kept = end;
    index = end;
  };
  while (index < text.length) {
    // Inside a string without an end only a one-character CSI can still start a sequence.
    if (index < failedUntil && text.charCodeAt(index) !== 0x9b) {
      index += 1;
      continue;
    }
    if (index >= failedUntil) failedUntil = -1;
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      const next = text.charCodeAt(index + 1);
      if (next === 0x5b) {
        let cursor = index + 2;
        while (isCsiParameter(text.charCodeAt(cursor))) cursor += 1;
        while (isCsiIntermediate(text.charCodeAt(cursor))) cursor += 1;
        if (isCsiFinal(text.charCodeAt(cursor))) removeThrough(cursor + 1);
        else index += 1;
        continue;
      }
      const stringLength = isStringIntroducer(code);
      if (stringLength > 0) {
        let cursor = index + stringLength;
        let invalid = false;
        for (; cursor < text.length; cursor += 1) {
          const bodyCode = text.charCodeAt(cursor);
          if (isStringEnd(bodyCode)) {
            cursor += 1;
            break;
          }
          if (bodyCode === 0x1b) {
            if (text.charCodeAt(cursor + 1) === 0x5c) cursor += 2;
            else invalid = true;
            break;
          }
        }
        if (invalid) failedUntil = cursor;
        removeThrough(invalid ? index + stringLength : cursor);
        continue;
      }
      if (isEscapeFinal(next)) removeThrough(index + 2);
      else index += 1;
      continue;
    }
    if (code === 0x9b) {
      let cursor = index + 1;
      while (isCsiParameter(text.charCodeAt(cursor))) cursor += 1;
      while (isCsiIntermediate(text.charCodeAt(cursor))) cursor += 1;
      if (isCsiFinal(text.charCodeAt(cursor))) removeThrough(cursor + 1);
      else index += 1;
      continue;
    }
    if (isC1StringIntroducer(code)) {
      let cursor = index + 1;
      let invalid = false;
      for (; cursor < text.length; cursor += 1) {
        const bodyCode = text.charCodeAt(cursor);
        if (isStringEnd(bodyCode)) {
          cursor += 1;
          break;
        }
        if (bodyCode === 0x1b) {
          if (text.charCodeAt(cursor + 1) === 0x5c) cursor += 2;
          else invalid = true;
          break;
        }
      }
      if (invalid) {
        failedUntil = cursor;
        index += 1;
        continue;
      }
      removeThrough(cursor);
      continue;
    }
    index += 1;
  }
  return kept === 0 ? text : output + text.slice(kept);
}

/** What {@link normalisedForDisplay} keeps: tab and newline are deleted unless the output keeps them. */
export interface DisplayNormalisation {
  readonly keepTab?: boolean;
  readonly keepNewline?: boolean;
  /** Keep a trailing unfinished CSI or ESC ({@link DISPLAY_TRAILING_PARTIAL_CSI}) for a caller that drops it itself (a capped read); deleted by default (r6). */
  readonly keepPartialEscape?: boolean;
}

/**
 * `text` NORMALISED for display, the first step of {@link normaliseMaskCut}: CRLF and a lone CR become a newline when
 * newlines are kept, whole ANSI escape sequences are deleted (an unfinished CSI at the very end too, unless keepPartialEscape), then every {@link DISPLAY_INVISIBLE_CHARACTERS} character is deleted, and tab and newline too
 * unless kept. A registered value with any of them between its characters is the value again, so the mask that follows
 * sees it whole, and no later step can delete a character and rejoin a value the mask missed.
 */
export function normalisedForDisplay(text: string, keep: DisplayNormalisation = {}): string {
  if (isPrintableAsciiOnly(text)) return text;
  const newline = keep.keepNewline === true;
  let out = stripAnsiSequences(regExpReplace(text, DISPLAY_CARRIAGE_RETURN, newline ? "\n" : ""));
  const partial = keep.keepPartialEscape === true ? (DISPLAY_TRAILING_PARTIAL_CSI.exec(out)?.[0] ?? "") : ""; // deleted with the rest unless the caller drops it itself (r6)
  out = `${regExpReplace(regExpReplace(out, DISPLAY_TRAILING_PARTIAL_CSI, ""), DISPLAY_INVISIBLE_CHARACTERS, "")}${partial}`;
  if (keep.keepTab !== true) out = regExpReplace(out, DISPLAY_TAB, "");
  if (!newline) out = regExpReplace(out, DISPLAY_NEWLINE, "");
  return out;
}

/** What {@link normaliseMaskCut} does beyond normalising and masking. */
export interface NormaliseMaskCutOptions extends DisplayNormalisation {
  /** Cut to this many characters (after masking); none: mask only. */
  readonly max?: number;
  /** Appended when the text was cut. */
  readonly suffix?: string;
  /** A trailing start of a registered value this long or longer is dropped (DISPLAY_CUT_PREFIX_MIN). */
  readonly prefixMin: number;
  /** Values this invocation holds that are not registered (a deploy token, a --token-file token, project secrets). */
  readonly remembered?: readonly string[];
  /** The text's end was already cut before it got here (a read cap): drop a trailing registered start even if not cut here. */
  readonly endWasCut?: boolean;
}

/**
 * r5 (fi-security ADDENDUM-4, R1/R2), the one display order: NORMALISE ({@link normalisedForDisplay}), THEN mask
 * registered and remembered values WHOLE in every output spelling on the normalised text (a value split only by a kept
 * tab or newline is masked whole as well, so the output never shows it in parts), THEN cut to `max` (never between a
 * surrogate pair's halves; the cut text masked again as a stream's end), THEN drop a trailing start of a registered or
 * remembered value of `prefixMin` or more characters (kept tabs and newlines inside it ignored). The read scope (saved
 * keys only when the text holds a candidate run) is decided on the normalised text with kept breaks removed. A masker
 * error gives the placeholder (a closed failure, reported).
 */
export function normaliseMaskCut(text: string, options: NormaliseMaskCutOptions & { readonly environment?: readonly string[] | PreparedDisplayEnvironment }): string { // environment: the credential values a displayTextMasker read once
  try {
    const scope = normalisedForDisplay(text, options);
    const masker = cutTextMasker(readScopeOf(text, scope), options.remembered ?? [], options.environment); // read scope on the RAW text too (r7 A1)
    const spellings = masker.spellings();
    // A value split only by characters a terminal deletes singly (ESC or a C1 introducer included) is masked whole first: the sequence strip could eat one of its characters (r5).
    const normal = normalisedForDisplay(maskedAcrossIgnorable(text, spellings, options.remembered === undefined || options.remembered.length === 0 ? EMPTY_STRING_SET : rememberedSpellingsOf(options.remembered), options.prefixMin), options);
    const whole = options.endWasCut === true ? masker.mask(maskedAcrossKeptBreaks(normal, spellings)) : completeTextMasked(masker.mask, maskedAcrossKeptBreaks(normal, spellings), options.prefixMin); // an uncut end keeps a start under prefixMin
    const max = options.max;
    if (max === undefined || whole.length <= max) return options.endWasCut === true ? withoutStartAcrossKeptBreaks(whole, spellings, options.prefixMin) : whole;
    let end = Math.max(0, max);
    if (end > 0 && isHighSurrogate(whole.charCodeAt(end - 1))) end -= 1;
    // environment-variable-name.ts normaliseMaskCut: cuts `whole`, already normalised and masked whole, so a value the cut ends inside is the placeholder by now.
    const shown = masker.mask(whole.slice(0, end));
    return `${withoutStartAcrossKeptBreaks(shown, spellings, options.prefixMin)}${options.suffix ?? ""}`;
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/** Whether a code unit is a kept break (tab or newline). */
function isKeptBreak(code: number): boolean {
  return code === 0x09 || code === 0x0a;
}

/** A spelling as matched across kept breaks: its own tabs and newlines left out; percent escapes in either case. */
function breaklessNeedle(spelling: string): { readonly needle: string; readonly folded: boolean } {
  const needle = regExpReplace(spelling, DISPLAY_KEPT_BREAKS, "");
  const folded = needle.includes("%");
  return { needle: folded ? needle.toLowerCase() : needle, folded };
}

/**
 * `text` with every occurrence of one of `spellings` that has kept tabs or newlines between its characters replaced
 * whole by the placeholder (overlapping occurrences merged). The exact spellings are left to the masker.
 */
const hasKeptBreak = regExpTester(/[\t\n]/u);

function maskedAcrossKeptBreaks(text: string, spellings: readonly string[]): string {
  if (isPrintableAsciiOnly(text) || !hasKeptBreak(text)) return text;
  const at: number[] = [];
  let compact = "";
  for (let index = 0; index < text.length; index += 1) {
    if (isKeptBreak(text.charCodeAt(index))) continue;
    at.push(index);
    compact += text.charAt(index);
  }
  const lower = compact.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const spelling of spellings) {
    const { needle, folded } = breaklessNeedle(spelling);
    if (needle.length === 0) continue;
    const hay = folded ? lower : compact;
    for (let found = hay.indexOf(needle); found !== -1; found = hay.indexOf(needle, found + 1)) spans.push([at[found] ?? 0, (at[found + needle.length - 1] ?? 0) + 1]);
  }
  if (spans.length === 0) return text;
  const covered = new Uint8Array(text.length);
  for (const [from, to] of spans) covered.fill(1, from, to);
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (covered[index] === 0) out += text.charAt(index);
    else if (index === 0 || covered[index - 1] === 0) out += REDACTED_PLACEHOLDER; // one placeholder per merged span
  }
  return out;
}

/**
 * `text` without its longest trailing fragment that, with kept tabs and newlines left out, is a start (or the whole) of
 * one of `spellings` of `prefixMin` or more characters: a value cut there leaves only its start.
 */
function withoutStartAcrossKeptBreaks(text: string, spellings: readonly string[], prefixMin: number): string {
  const min = Math.max(1, prefixMin);
  let drop = 0;
  for (const spelling of spellings) {
    const { needle, folded } = breaklessNeedle(spelling);
    if (needle.length < min) continue;
    let tail = "";
    for (let from = text.length - 1; from >= 0; from -= 1) {
      const code = text.charCodeAt(from);
      if (isKeptBreak(code)) continue;
      const char = text.charAt(from);
      tail = `${folded ? char.toLowerCase() : char}${tail}`;
      if (tail.length > needle.length) break;
      if (tail.length >= min && text.length - from > drop && needle.startsWith(tail)) drop = text.length - from;
    }
  }
  // environment-variable-name.ts withoutStartAcrossKeptBreaks: drops a registered start from the end; what is kept is the text before it.
  return drop === 0 ? text : text.slice(0, text.length - drop);
}

/** A control, format or other default-ignorable character, a line or paragraph separator, a tag or a variation selector (any plane): one a terminal or a sanitizer may delete or show as nothing ({@link isDisplaySkippable}, r8 P2-5). */
const DISPLAY_IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;
const isDisplayIgnorable = regExpTester(DISPLAY_IGNORABLE);

/**
 * `text` with every occurrence of one of `spellings` that has {@link DISPLAY_IGNORABLE} characters between its
 * characters replaced whole by the placeholder (overlapping occurrences merged), before normalisation deletes them.
 * Matched in each of {@link ignorableViews} (an "ESC [" or "ESC ]" split included). A registered spelling counts from 8
 * characters; a `remembered` one (a deploy token, a project secret) from `rememberedMin` (DISPLAY_CUT_PREFIX_MIN), as
 * the exact masker masks it unsplit (r6).
 */
function maskedAcrossIgnorable(text: string, spellings: readonly string[], remembered: ReadonlySet<string> = new Set(), rememberedMin = 8): string {
  const spans = wholesAcrossIgnorable(text, spellings, remembered, rememberedMin);
  if (spans.length === 0) return text;
  const covered = new Uint8Array(text.length);
  for (const [from, to] of spans) covered.fill(1, from, to);
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (covered[index] === 0) out += text.charAt(index);
    else if (index === 0 || covered[index - 1] === 0) out += REDACTED_PLACEHOLDER; // one placeholder per merged span
  }
  return out;
}

/** Where {@link maskedAcrossIgnorable} finds a value. */
function wholesAcrossIgnorable(text: string, spellings: readonly string[], remembered: ReadonlySet<string> = new Set(), rememberedMin = 8): Array<[number, number]> {
  if (spellings.length === 0 || isPrintableAsciiOnly(text) || !isDisplayIgnorable(text)) return [];
  const skip = isDisplaySkippable; // by code point: a tag or a variation selector is a surrogate pair (r8 P2-5)
  const spans: Array<[number, number]> = [];
  for (const view of ignorableViews(text, skip)) {
    const at: number[] = [];
    let compact = "";
    for (let index = 0; index < text.length; index += 1) {
      if (view[index] === 1) continue;
      at.push(index);
      compact += text.charAt(index);
    }
    const lower = compact.toLowerCase();
    for (const spelling of spellings) {
      let needle = "";
      for (const char of spelling) if (!skip(char.codePointAt(0) ?? 0)) needle += char;
      if (needle.length < (remembered.has(spelling) ? Math.max(1, rememberedMin) : 8)) continue; // the registered floor; a remembered spelling's is rememberedMin
      const folded = needle.includes("%");
      const hay = folded ? lower : compact;
      if (folded) needle = needle.toLowerCase();
      for (let found = hay.indexOf(needle); found !== -1; found = hay.indexOf(needle, found + 1)) spans.push([at[found] ?? 0, (at[found + needle.length - 1] ?? 0) + 1]);
    }
  }
  return spans;
}

/**
 * The code units {@link maskedAcrossIgnorable} leaves out of `text`, one array per view (1: left out): the ignorable
 * characters; those and the character after an ESC that opens a sequence or ends a two-character escape (@ to _, so
 * "[", "]", "P"); those and a CSI's parameter and intermediate bytes after its introducer (ESC [ or U+009B). A value
 * split by an introducer whose sequence ends inside the value is whole in one of them (r6).
 */
function ignorableViews(text: string, skip: (code: number) => boolean): Uint8Array[] {
  const ignorable = new Uint8Array(text.length);
  for (let index = 0, width = 1; index < text.length; index += width) { const point = text.codePointAt(index) ?? 0; width = point > 0xffff ? 2 : 1; if (skip(point)) ignorable.fill(1, index, index + width); } // by code point (r8 P2-5)
  const introducer = Uint8Array.from(ignorable);
  const csi = Uint8Array.from(ignorable);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    let next = index + 1;
    const after = next < text.length ? text.charCodeAt(next) : -1;
    if (code === 0x1b && after >= 0x40 && after <= 0x5f) {
      introducer[next] = 1;
      csi[next] = 1;
      if (after !== 0x5b) continue;
      next += 1;
    } else if (code !== 0x9b) continue;
    for (; next < text.length && text.charCodeAt(next) >= 0x20 && text.charCodeAt(next) <= 0x3f; next += 1) csi[next] = 1;
  }
  return [ignorable, introducer, csi, ...csiParameterSplitViews(text, introducer)]; // r7 A2
}

/** The output spellings ({@link outputSpellingsOf}) of `remembered`'s non-empty values, as {@link cutTextMasker}'s spellings() gives them. */
function rememberedSpellingsOf(remembered: readonly string[] = []): ReadonlySet<string> {
  return new Set(remembered.filter((value) => typeof value === "string" && value !== "").flatMap((value) => outputSpellingsOf(value)).map((spelling) => Buffer.from(asLatin1Bytes(spelling), "latin1").toString("utf8")));
}

/**
 * {@link normaliseMaskCut}'s read scope (r7, A1): the views of the RAW `text` with only the characters a terminal
 * deletes singly left out ({@link ignorableViews}: {@link DISPLAY_IGNORABLE}, ESC, the C1 introducers and the byte after
 * an ESC that opens a sequence; the first is the raw text without every {@link isDisplaySkippable} code point), and the `normalised` text,
 * each without kept breaks, joined by spaces. A string-to-end introducer deletes the rest of the normalised text, so a
 * saved key split by one has no candidate run there (its head is short, or holds no digit); joined across the
 * introducer it has one here, so the saved keys are read and the key is masked whole. A view only adds reads.
 */
function readScopeOf(text: string, normalised: string): string {
  if (isPrintableAsciiOnly(text) && normalised === text) return `${text} ${text} ${text} ${text}`;
  const skip = isDisplaySkippable; // the ONE predicate of the matching views (r8 P2-5)
  const views = ignorableViews(text, skip).map((view) => {
    let compact = "";
    for (let index = 0; index < text.length; index += 1) if (view[index] !== 1) compact += text.charAt(index);
    return compact;
  });
  return [normalised, ...views].map((view) => regExpReplace(view, DISPLAY_KEPT_BREAKS, "")).join(" "); // the first view: the raw text without every isDisplaySkippable code point (a superset of DISPLAY_INVISIBLE_CHARACTERS)
}

/**
 * r8 (lens r7 P2-5, fi-security): THE predicate, by CODE POINT, of the views that rejoin a value split by a
 * character a terminal or a sanitizer deletes or shows as nothing (readScopeOf, ignorableViews, maskedAcrossIgnorable).
 * Built from Unicode properties (Default_Ignorable_Code_Point, Cf, Cc, Zl, Zp) plus the tag block (U+E0000-U+E007F) and
 * the variation-selector supplement (U+E0100-U+E01EF), not a hand list; a superset of DISPLAY_INVISIBLE_CHARACTERS (what
 * the normalisation deletes) and of the earlier Cc/Cf/Default_Ignorable set.
 */
export function isDisplaySkippable(codePoint: number): boolean {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return false;
  if (codePoint >= 0x20 && codePoint <= 0x7e) return false;
  return isDisplayIgnorable(String.fromCodePoint(codePoint));
}

/** The source of DISPLAY_INVISIBLE_CHARACTERS (what normalisedForDisplay deletes), for the superset check of {@link isDisplaySkippable}. */
export const DISPLAY_INVISIBLE_SOURCE = DISPLAY_INVISIBLE_CHARACTERS.source;

/** The longest CSI parameter start {@link csiParameterSplitViews} leaves out (a value split by a longer one is not seen whole). */
const CSI_PARAMETER_SPLIT_MAX = 16;

/**
 * Views for a CSI whose parameter run runs into a value's own digits (r7, A2): `base` (the introducer view)
 * with, after each CSI introducer (ESC [ or U+009B), only the first `k` parameter bytes (0 to ?) also left out, one
 * view per `k` from 1 to the longest run (at most {@link CSI_PARAMETER_SPLIT_MAX}). The whole-sequence deletion eats
 * the value's digits and its next character as the CSI's parameters and final byte; in the view for the inserted
 * parameters' length the value is whole, so it is masked first.
 */
function csiParameterSplitViews(text: string, base: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x9b) starts.push(index + 1);
    else if (code === 0x1b && text.charCodeAt(index + 1) === 0x5b) starts.push(index + 2);
  }
  const runs = starts.map((start) => {
    let end = start;
    while (end < text.length && text.charCodeAt(end) >= 0x30 && text.charCodeAt(end) <= 0x3f) end += 1;
    return end - start;
  });
  const longest = Math.min(CSI_PARAMETER_SPLIT_MAX, Math.max(0, ...runs));
  const views: Uint8Array[] = [];
  for (let k = 1; k <= longest; k += 1) {
    const view = Uint8Array.from(base);
    starts.forEach((start, at) => view.fill(1, start, start + Math.min(k, runs[at] ?? 0)));
    views.push(view);
  }
  return views;
}

/** Appended to a complete text so the mask stream's end rule does not apply to the text's own end. */
const COMPLETE_TEXT_END = " ";
/** The placeholder at a masked text's end. */
const REDACTED_AT_END = /\[redacted\]$/u;

/**
 * `text` (complete, not cut) masked by `mask`, a mask stream whose end rule masks any trailing start of a protected
 * value after a non-letter, from 1 character. A complete text's trailing start shorter than `floor` (DISPLAY_CUT_PREFIX_MIN)
 * is kept, as the display keeps one at a cut: a deploy token that begins with "a" masks the "a" of "thread_a" otherwise.
 * The text is masked again with a space appended; that result is used only when it equals the first one with the end
 * placeholder replaced by the text's own last 1 or 2 characters. A start of `floor` or more characters, a whole value and
 * every other difference keep the first result.
 */
export function completeTextMasked(mask: (text: string) => string, text: string, floor: number): string {
  const masked = mask(text);
  if (!masked.endsWith(REDACTED_PLACEHOLDER)) return masked;
  const open = mask(`${text}${COMPLETE_TEXT_END}`);
  const head = regExpReplace(masked, REDACTED_AT_END, "");
  let tail = "";
  for (let at = text.length - 1; at >= 0 && tail.length < floor - 1; at -= 1) {
    tail = `${text.charAt(at)}${tail}`;
    if (open === `${head}${tail}${COMPLETE_TEXT_END}`) return `${head}${tail}`;
  }
  return masked;
}

/**
 * A typed value echoed back whole ({@link maskEchoedValue}) is a complete text: a trailing start of a credential value shorter
 * than this is kept, as a complete display text keeps one (display-cut.ts DISPLAY_CUT_PREFIX_MIN, the same value). A start of
 * this many characters or more, a whole value and a value inside the text stay masked.
 */
export const ECHO_PREFIX_FLOOR = 3;

/**
 * The credential values of this process's environment as {@link normaliseMaskCut} reads them for each text when none are
 * passed (passphrase names included), read once for a caller that shows many texts (display-cut.ts displayTextMasker).
 */
export function displayEnvironmentSecretValues(): readonly string[] {
  return credentialEnvironmentValues(process.env, true);
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const PREPARED_DISPLAY_ENVIRONMENT = Symbol("prepared display environment");

/** Precomputed output spellings of the process's credential environment values, built once per displayTextMasker. */
export interface PreparedDisplayEnvironment {
  readonly [PREPARED_DISPLAY_ENVIRONMENT]: true;
  readonly spellingsBytes: readonly string[];
  readonly spellingsUtf8: readonly string[];
}

function isPreparedDisplayEnvironment(value: unknown): value is PreparedDisplayEnvironment {
  return typeof value === "object" && value !== null && Object.hasOwn(value, PREPARED_DISPLAY_ENVIRONMENT);
}

/** Reads the credential environment values once and prepares their output spellings in both latin1 bytes and UTF-8. */
export function prepareDisplayEnvironmentSecrets(): PreparedDisplayEnvironment {
  const spellingsBytes = [...new Set(credentialEnvironmentValues(process.env, true).flatMap((value) => outputSpellingsOf(value)).map(asLatin1Bytes))];
  const spellingsUtf8 = spellingsBytes.map((spelling) => Buffer.from(spelling, "latin1").toString("utf8"));
  return { [PREPARED_DISPLAY_ENVIRONMENT]: true, spellingsBytes, spellingsUtf8 };
}

/** True when every code unit is printable ASCII (0x20..0x7e): no controls, ANSI introducers, tabs, newlines, or invisibles. */
function isPrintableAsciiOnly(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/** What {@link maskExternalText} takes besides the text. Its order is fixed. */
export interface MaskExternalTextOptions {
  /** The shape rules, which run last: core's free-text rules unless the caller has its own. */
  readonly shapes?: (text: string) => string;
  /** For a display that shows hidden characters as marks: they stay, and a known value with one inside is still hidden. */
  readonly keepHidden?: boolean;
  /** The text may have been shortened before it got here: a start of a known value left at a cut is hidden too, from 3 characters on. */
  readonly mayBeCut?: boolean;
  /** The text is a name or an id (json-field-kinds.ts): a known value that reads like a name itself stays. */
  readonly isName?: boolean;
  /** The text is what a person or the model wrote: a saved value under 16 characters stays, because it can be an ordinary word (on the screen: under 12). */
  readonly isAnswer?: boolean;
  /** The text is drawn live or stands on an approval card: an environment value that reads like ordinary text stays (readable-value.ts). A saved one never does. */
  readonly onScreen?: boolean;
}

/**
 * THE order for text Omega did not write (a provider's error, a tool's output, a stored turn) before it is shown or kept:
 * 1. escape sequences, control characters and direction marks go (the terminal sanitizer's rule);
 * 2. known values: the credential-named environment values, the saved keys (connect/stored-secret-values.ts) and every value
 *    this process has held (connect/known-secret-values.ts), so a key that was replaced while a chat is open is still one;
 * 3. shapes (`shapes`).
 * Steps 2 and 3 look at a copy without zero-width and other invisible characters too ({@link shapesAcrossHidden}), and only
 * a stretch that is a key there is hidden: in all other text those characters stay (joined emoji, Persian, Hindi).
 * A value is whole when it is looked for, so no later rule and no cut leaves a part of it. The saved keys are read in the
 * output boundary's scope (when the text holds a run a key could be, or a cut), through its own read when it is installed.
 * A start of a known value that stands before a cut mark (`...`) is hidden as well, from 4 characters on, as the output boundary does.
 * A masker that cannot finish gives the placeholder (a closed failure, reported).
 */
export function maskExternalText(text: string, options: MaskExternalTextOptions = {}): string {
  if (text === "") return text;
  const shapes = options.shapes ?? redactSecretsInText;
  try {
    const cut = options.mayBeCut === true;
    const read = knownSpellingsFor(text, cut, options);
    const known = options.isName === true ? { ...read, spellings: hiddenInNames(read.spellings) } : read;
    const found = maskedWithHidden(text, known.spellings);
    // Looked for again: a removed escape sequence can have stood inside a value.
    const masked = options.keepHidden === true ? found : maskedWithHidden(sanitizedTerminalText(found), known.spellings);
    const hidden = known.refused ? withLongRunsHidden(masked) : known.unreadable ? maskAsBoundary(masked, true, options.onScreen) : cut && options.isName !== true ? completeTextMasked((part) => maskAsBoundary(part, true, options.onScreen), knownStartsHidden(masked, known.spellings, true), ECHO_PREFIX_FLOOR) : options.isName === true ? masked : knownStartsHidden(masked, known.spellings, false);
    return shapesAcrossHidden(options.isName === true ? hidden : restHidden(hidden), shapes);
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/** `text` with each of `values` hidden where it stands whole, also with control or hidden characters inside; nothing else changes. */
export function maskValuesWithHidden(text: string, values: readonly string[]): string {
  return isPrintableAsciiOnly(text) ? text : maskedWithHidden(text, values.filter((value) => value.length >= 8).flatMap(outputSpellingsOf));
}

/** Every character {@link isDisplaySkippable} holds. */
const HIDDEN_ANYWHERE = new RegExp(DISPLAY_IGNORABLE.source, "gu");

/** Hidden characters that may stand inside a key: not a tab or a line end, which divide words. */
const HIDDEN_IN_LINE = new RegExp(`(?![\\t\\n\\r])${DISPLAY_IGNORABLE.source}`, "gu");

/** Blanks that are not a plain space: a known value is found across them too, a shape is not (they divide words). */
const ODD_BLANK = /[\t\u00a0\u202f\u2800\u3164\uffa0]/gu;

/** The same characters as a JSON text writes them. */
const HIDDEN_ESCAPES = /(?<!\\)(?:\\+u[0-9a-fA-F]{4})+/gu;

/**
 * `shapes` over `text`, with a key found that has hidden characters inside. The rules run over a copy without them; what
 * they hide there is hidden in `text`, whose other characters stay as they are. What can be read in the result is what
 * the rules left of the copy, so a stretch that is hard to place loses hidden characters and never shows a key. Then the
 * rules run over the text itself: a hidden character can also be all that parts a key from the word before it.
 */
export function shapesAcrossHidden(text: string, shapes: (text: string) => string): string {
  return shapes(hiddenKeyShapes(text, shapes));
}

/** Only the first half of {@link shapesAcrossHidden}: text without a hidden character in it is returned as it is. */
export function hiddenKeyShapes(text: string, shapes: (text: string) => string): string {
  const skipped = hiddenInLine(text);
  if (skipped === undefined) return text;
  const at: number[] = [];
  let copy = "";
  for (let index = 0; index < text.length; index += 1) if (skipped[index] !== 1) { at.push(index); copy += text.charAt(index); }
  const shaped = shapes(copy);
  return shaped === copy ? text : withHiddenKept(text, copy, at, shaped);
}

/** Which characters of `text` are hidden ones, raw or as JSON escapes; undefined when none is. */
function hiddenInLine(text: string): Uint8Array | undefined {
  const escapes = text.includes("\\u");
  if (!escapes && isPrintableAsciiOnly(text)) return undefined;
  const skipped = new Uint8Array(text.length);
  let any = false;
  const skip = (start: number, end: number): void => { skipped.fill(1, start, end); any = true; };
  for (const found of text.matchAll(HIDDEN_IN_LINE)) skip(found.index, found.index + found[0].length);
  if (escapes) for (const run of text.matchAll(HIDDEN_ESCAPES)) {
    const units = [...run[0].matchAll(/\\+u([0-9a-fA-F]{4})/gu)].map((unit) => ({ start: run.index + unit.index, end: run.index + unit.index + unit[0].length, code: Number.parseInt(unit[1] ?? "", 16) }));
    for (let index = 0; index < units.length; index += 1) {
      const unit = units[index]!;
      const next = units[index + 1];
      const pair = isHighSurrogate(unit.code) && next !== undefined && next.code >= 0xdc00 && next.code <= 0xdfff;
      const point = pair ? 0x10000 + ((unit.code - 0xd800) << 10) + (next.code - 0xdc00) : unit.code;
      if (point !== 0x09 && point !== 0x0a && point !== 0x0d && isDisplaySkippable(point)) skip(unit.start, pair ? next.end : unit.end);
      if (pair) index += 1;
    }
  }
  return any ? skipped : undefined;
}

/** How far {@link withHiddenKept} looks for the place where the copy goes on after a hidden stretch. */
const RESUME_WINDOW = 16_384;
const RESUME_PROBE = 12;
const MARKER_MAX = 200;

/** `shaped` (the rules' result for `copy`), with the hidden characters of `text` put back where its own characters stayed. */
function withHiddenKept(text: string, copy: string, at: readonly number[], shaped: string): string {
  let out = "";
  let from = 0;
  let index = 0;
  let next = 0;
  while (next < shaped.length) {
    if (index < copy.length && copy.charCodeAt(index) === shaped.charCodeAt(next)) {
      const end = (at[index] ?? 0) + 1;
      out += text.slice(from, end);
      from = end;
      index += 1;
      next += 1;
      continue;
    }
    const ahead = copy.slice(index, index + RESUME_WINDOW);
    let marker = 1;
    let resumed = -1;
    for (; marker <= MARKER_MAX && next + marker <= shaped.length; marker += 1) {
      const probe = shaped.slice(next + marker, next + marker + RESUME_PROBE);
      if (next + marker + RESUME_PROBE >= shaped.length) resumed = copy.length - probe.length >= index && copy.endsWith(probe) ? copy.length - probe.length : -1;
      else { const found = ahead.indexOf(probe); resumed = found === -1 ? -1 : index + found; }
      if (resumed !== -1) break;
    }
    if (resumed === -1) return out + shaped.slice(next);
    out += shaped.slice(next, next + marker);
    next += marker;
    index = resumed;
    from = index < at.length ? at[index] ?? text.length : text.length;
  }
  return index === copy.length ? out + text.slice(from) : out;
}

/** What a display puts where it cut a text. */
const CUT_MARK = /\u2026|\.\.\./u;

/**
 * `text` with a start of a known value hidden where the text was cut: before a cut mark, and with `atEnd` at the end too.
 * The output boundary does this for the values it reads now; this one also knows the values that were replaced.
 */
function knownStartsHidden(text: string, spellings: readonly string[], atEnd: boolean): string {
  if (spellings.length === 0 || (!atEnd && !regExpTest(CUT_MARK, text))) return text;
  const values = spellings.map(asLatin1Bytes);
  const starts = (part: string): string => {
    const mask = new OutputMaskStream({ always: values, triggers: [], gated: () => [], gatedFailClosed: () => false, placeholder: REDACTED_PLACEHOLDER });
    const out = mask.push(asLatin1Bytes(part)) + mask.flush();
    return mask.failure !== undefined ? REDACTED_PLACEHOLDER : Buffer.from(out, "latin1").toString("utf8");
  };
  if (atEnd) return completeTextMasked(starts, text, ECHO_PREFIX_FLOOR);
  const open = starts(`${text}${COMPLETE_TEXT_END}`);
  return open.endsWith(COMPLETE_TEXT_END) ? open.slice(0, -COMPLETE_TEXT_END.length) : open;
}

/** The longest error text that is looked at. A provider can answer with any length, and a person sees a few hundred characters. */
const ERROR_TEXT_MAX = 65_536;

/** An error's text, cut before anything reads it: at most {@link ERROR_TEXT_MAX} characters, without the word at the mark. */
export function boundedErrorText(text: string): string {
  return text.length <= ERROR_TEXT_MAX ? text : `${text.slice(0, wordStart(text, ERROR_TEXT_MAX))}\u2026`;
}

/** What stands directly after a hidden value and goes on as the same word. */
const REST_OF_WORD = /(\[redacted(?:-[a-z]+)?\])(?:\p{DI}*[\w-])+/gu;
/** The same in a header value, where more characters belong to the credential. A period at the end is the sentence's. */
const REST_OF_HEADER = /(\b(?:Bearer|Basic)[\s\p{DI}]+\[redacted(?:-[a-z]+)?\])[\w\-.+/=~\p{DI}]*[\w\-+/=~]/giu;
/** `text` with the rest of a longer key hidden too, when that key starts with a known value. No other text changes. */
function restHidden(text: string): string {
  return text.includes("[redacted") ? regExpReplace(regExpReplace(text, REST_OF_HEADER, "$1"), REST_OF_WORD, "$1") : text;
}
function maskedWithHidden(text: string, spellings: readonly string[]): string {
  return maskedWhole(acrossHidden(text, spellings), spellings);
}

/** Every place where {@link maskedWithHidden} finds a whole value, in any of the forms it knows. */
function wholesIn(text: string, spellings: readonly string[]): ReadonlyArray<readonly [number, number]> {
  return [...wholesAcrossIgnorable(text, spellings), ...wholesAcrossEscapes(text, spellings), ...wholesAsWritten(text, spellings)];
}

/** `text` with each value hidden that has hidden characters inside, raw or as JSON escapes. */
function acrossHidden(text: string, spellings: readonly string[]): string {
  return maskedAcrossEscapes(isPrintableAsciiOnly(text) ? text : maskedAcrossIgnorable(text, spellings), spellings);
}

/** `text` with every known value hidden, also with hidden characters inside, and the rest of a longer key that starts with one. No shape rule runs, and nothing else changes. */
export function maskKnownValues(text: string, options: Pick<MaskExternalTextOptions, "isName" | "isAnswer" | "onScreen"> = {}): string {
  if (text === "") return text;
  try {
    const { spellings } = knownSpellingsFor(text, false, options);
    return options.isName === true ? maskedWithHidden(text, hiddenInNames(spellings)) : restHidden(knownStartsHidden(maskedWithHidden(text, spellings), spellings, false));
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/**
 * {@link maskKnownValues} for an answer that was cut at each of `cuts`. The start of a known value directly before a cut is
 * hidden too, also when the text after it does not go on with that value: a model can write the word or the sentence again.
 * One or two characters stay, by the rule for every text that may be cut ({@link ECHO_PREFIX_FLOOR}).
 */
export function maskCutAnswer(text: string, cuts: readonly number[] = [text.length]): string {
  if (text === "") return text;
  try {
    const { spellings } = knownSpellingsFor("", true, { isAnswer: true });
    const masked = partsHidden(text, startsAtCuts(text, cuts, spellings));
    return restHidden(knownStartsHidden(maskedWithHidden(masked, spellings), spellings, cuts.includes(text.length)));
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/** The start of a known value that `text` ends in, when it is long enough to be hidden where a text is cut. */
export function knownStartAtCut(text: string): string {
  try {
    const start = text.slice(knownStart(text, knownSpellingsFor("", true, { isAnswer: true }).spellings));
    return start.length < ECHO_PREFIX_FLOOR ? "" : start;
  } catch {
    reportOutputMaskError();
    return "";
  }
}

interface TextPart {
  readonly from: number;
  readonly end: number;
}

/** `text` with each of `parts` hidden. Two parts that share a character are hidden as one. */
function partsHidden(text: string, parts: readonly TextPart[]): string {
  let masked = "";
  let at = 0;
  for (const { from, end } of [...parts].sort((a, b) => a.from - b.from)) {
    if (from >= at) masked += text.slice(at, from) + REDACTED_PLACEHOLDER;
    at = Math.max(at, end);
  }
  return masked + text.slice(at);
}

/** The parts of `text` to hide for the starts of known values that stand directly before one of `cuts`. */
function startsAtCuts(text: string, cuts: readonly number[], spellings: readonly string[]): TextPart[] {
  const parts = cuts.flatMap((cut) => startAtCut(text, cut, spellings) ?? []);
  if (parts.length === 0) return parts;
  const wholes = wholesIn(text, spellings);
  return parts.map((part) => {
    // A whole value is hidden whole, in every form it is found in, also when only a character of it is in the part.
    let { from, end } = part;
    for (let length = -1; length !== end - from; ) {
      length = end - from;
      for (const [start, stop] of wholes) if (start < end && stop > from) { from = Math.min(from, start); end = Math.max(end, stop); }
    }
    return { from, end };
  });
}

/**
 * The part of `text` to hide for a start of a known value directly before `cut`: as far as a value goes on after the cut.
 * A value that is written again there keeps its own beginning, also when the first one could go on with it.
 * Undefined when the start is too short to be hidden.
 */
function startAtCut(text: string, cut: number, spellings: readonly string[]): TextPart | undefined {
  const start = knownStart(text.slice(0, cut), spellings);
  if (cut - start < ECHO_PREFIX_FLOOR) return undefined;
  /** How far a known value goes on that begins at `from`. */
  const reach = (from: number): number => {
    let end = from;
    for (const spelling of spellings) {
      let same = 0;
      while (same < spelling.length && text.charCodeAt(from + same) === spelling.charCodeAt(same)) same += 1;
      end = Math.max(end, from + same);
    }
    return end;
  };
  let end = cut;
  for (let from = start; cut - from >= ECHO_PREFIX_FLOOR; from += 1) end = Math.max(end, reach(from));
  if (!spellings.includes(text.slice(start, end))) for (let from = cut; from < end; from += 1) if (reach(from) > end) end = from;
  return { from: start, end };
}

/** {@link maskKnownValues} on every string of a turn's JSON record; its keys and numbers are left to the output boundary. */
export function maskKnownValuesInJson(value: unknown): unknown {
  const isName = namingFields();
  const masked = (holder: unknown, name: string, entry: unknown): unknown => {
    const item = entry !== null && typeof entry === "object" && typeof (entry as { toJSON?: unknown }).toJSON === "function" ? (entry as { toJSON: () => unknown }).toJSON() : entry;
    const named = isName(holder, name, item);
    if (typeof item === "string") return maskKnownValues(item, { isName: named, isAnswer: true });
    if (Array.isArray(item)) return item.map((each, index) => masked(item, String(index), each));
    return item !== null && typeof item === "object" ? Object.fromEntries(Object.entries(item).map(([key, each]) => [key, masked(item, key, each)])) : item;
  };
  return masked(undefined, "", value);
}

/** An answer that arrives in pieces, with known values hidden as {@link maskKnownValues} hides them in one. */
export interface KnownValueStream {
  /** What can be written now: the end of the text waits while it can be the start of a known value. */
  push(piece: string): string;
  /** The end that waits now. It keeps waiting: `push` or `end` gives it, or what hides it. */
  waiting(): string;
  /** The rest. Call it before anything else is written, and at the end. With `cut` the text broke off here ({@link maskCutAnswer}). */
  end(cut?: boolean): string;
  /** The text was cut here and goes on with the next piece: a start of a known value here is hidden also when the text goes on differently. */
  cut(): void;
  /** Remembers this place in the text: the function it gives goes back to it, for a part that comes a second time. */
  mark(): () => void;
}

/** How much of the shown text {@link knownValueStream} keeps, to see that a hidden value goes on in the next piece. */
const REST_WINDOW = 64;
/** Text after a hidden value that can still belong to it: it depends on what comes next. */
const REST_OPEN = /\[redacted(?:-[a-z]+)?\]([.\p{DI}]+)$/u;
/** `text` behind the start it shares with `before`. */
function textAfter(before: string, text: string): string {
  let same = 0;
  while (same < before.length && before.charCodeAt(same) === text.charCodeAt(same)) same += 1;
  return text.slice(same);
}
export function knownValueStream(options: ScreenOption = {}): KnownValueStream {
  let spellings: readonly string[] | undefined;
  let heldCount = 0;
  let held = "";
  /** The cuts in `held`, by the characters before them. */
  let cuts: readonly number[] = [];
  let before = "";
  let open = "";
  /** `out` without the rest of a longer key whose start was hidden, in this piece or in an earlier one. */
  const shown = (out: string, last: boolean): string => {
    const text = restHidden(before + open + out);
    const waits = last ? undefined : regExpExec(REST_OPEN, text)?.[1];
    open = waits !== undefined && waits.length <= REST_WINDOW ? waits : "";
    const kept = open === "" ? text : text.slice(0, -open.length);
    const added = textAfter(before, kept);
    before = last ? "" : kept.slice(-REST_WINDOW);
    return added;
  };
  return {
    push(piece) {
      if (piece === "") return "";
      if (cuts.length > 0 && piece.length > 1) {
        // One character at a time, to see where the text stops to be the value's.
        let out = "";
        let at = 0;
        while (cuts.length > 0 && at < piece.length) out += this.push(piece.charAt(at++));
        return out + this.push(piece.slice(at));
      }
      try {
        const count = currentHeldSecretValues().length;
        if (spellings === undefined || count !== heldCount) spellings = knownSpellingsFor("", true, { ...options, isAnswer: true }).spellings; // a key can be saved while the answer arrives
        heldCount = count;
        let next = held + piece;
        const lastCut = cuts.at(-1);
        if (lastCut !== undefined) {
          const open = knownStart(next, spellings);
          const parts = open < lastCut ? [] : startsAtCuts(next, cuts, spellings);
          if (open < lastCut || parts.some(({ end }) => open < end)) { // what is to hide can still change
            held = next;
            return "";
          }
          next = partsHidden(next, parts);
          cuts = [];
        }
        const text = maskedWithHidden(next, spellings);
        const from = knownStart(text, spellings);
        held = text.slice(from);
        return shown(text.slice(0, from), false);
      } catch {
        held = "";
        open = "";
        before = REDACTED_PLACEHOLDER;
        reportOutputMaskError();
        return REDACTED_PLACEHOLDER;
      }
    },
    waiting: () => textAfter(before, restHidden(before + open + held)),
    end(cut = false) {
      const rest = held;
      held = "";
      spellings = undefined; // the next text can come after a new sign-in
      const wasCut = cut || cuts.length > 0;
      cuts = [];
      return shown(wasCut && rest.length >= ECHO_PREFIX_FLOOR ? REDACTED_PLACEHOLDER : withStartHidden(rest), true);
    },
    cut() {
      if (held.length >= ECHO_PREFIX_FLOOR) cuts = [...cuts, held.length];
    },
    mark() {
      const was = { held, before, open, cuts };
      return () => ({ held, before, open, cuts } = was);
    }
  };
}
/** The start of a known value a text ended in: hidden from 8 characters on, or from 4 with a hidden character inside. */
function withStartHidden(start: string): string {
  return start.length >= 8 || (start.length > ECHO_PREFIX_FLOOR && hiddenInLine(start) !== undefined) ? REDACTED_PLACEHOLDER : start;
}

/** The whole of an answer that is still growing, for a display that draws it again: known values hidden, and no start of one at its end. */
export function growingTextMasked(text: string, options: ScreenOption = {}): string {
  if (text === "") return text;
  try {
    const { spellings } = knownSpellingsFor("", true, { ...options, isAnswer: true });
    const masked = maskedWithHidden(text, spellings);
    return restHidden(masked.slice(0, knownStart(masked, spellings)));
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}

/** Where the start of a known value begins at the end of `text`, hidden characters left out; its length when there is none. */
function knownStart(text: string, spellings: readonly string[]): number {
  if (spellings.length === 0) return text.length;
  const offset = Math.max(0, text.length - 2 * RESUME_WINDOW);
  const tail = text.slice(offset);
  const skipped = hiddenInLine(tail) ?? new Uint8Array(tail.length);
  for (const blank of tail.matchAll(ODD_BLANK)) skipped[blank.index] = 1;
  const at: number[] = [];
  let copy = "";
  for (let index = 0; index < tail.length; index += 1) if (skipped[index] !== 1) { at.push(index); copy += tail.charAt(index); }
  const plain = copy.replace(/(?<!\\)\\+(?:u[0-9a-fA-F]{0,3})?$/u, ""); // an escape that has not arrived whole
  const last = plain.charCodeAt(plain.length - 1);
  let longest = 0;
  for (const spelling of spellings) {
    for (let length = Math.min(spelling.length - 1, plain.length); length > longest; length -= 1) {
      if (spelling.charCodeAt(length - 1) === last && plain.endsWith(spelling.slice(0, length))) longest = length;
    }
  }
  return longest === 0 ? text.length : offset + (at[plain.length - longest] ?? 0);
}

/** A character a JSON text writes as an escape, however many times the text was quoted. A run of backslashes is read from its start only: linear. */
const JSON_ESCAPE = /(?<!\\)\\+(?:u([0-9a-fA-F]{4})|([bfnrt]))/gu;
const JSON_SHORT_ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Where a terminal sequence can begin. */
const SEQUENCE_START = /[\u001b\u0090\u0098\u009b\u009d-\u009f]/gu;
/** Colours and movement, or one character after ESC. */
const SHORT_SEQUENCE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/uy;
/** The beginning of a title, a link or another text for the terminal, which has an end of its own. */
const TEXT_SEQUENCE = /\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f]/uy;
const TEXT_SEQUENCE_STOP = /[\u0007\u001b\u009c]/gu;

/** `view` with every whole terminal sequence of `text` marked. The next stop is looked for once, however many beginnings stand before it: linear. */
function markSequences(text: string, view: Uint8Array): void {
  let stop = -1;
  for (let at = 0; ; ) {
    SEQUENCE_START.lastIndex = at;
    const start = SEQUENCE_START.exec(text)?.index;
    if (start === undefined) return;
    let end = -1;
    TEXT_SEQUENCE.lastIndex = start;
    if (TEXT_SEQUENCE.test(text)) {
      const from = TEXT_SEQUENCE.lastIndex;
      if (stop < from) {
        TEXT_SEQUENCE_STOP.lastIndex = from;
        stop = TEXT_SEQUENCE_STOP.exec(text)?.index ?? text.length;
      }
      if (stop < text.length) end = text[stop] !== "\u001b" ? stop + 1 : text[stop + 1] === "\\" ? stop + 2 : -1;
    }
    if (end === -1) {
      SHORT_SEQUENCE.lastIndex = start;
      if (SHORT_SEQUENCE.test(text)) end = SHORT_SEQUENCE.lastIndex;
    }
    if (end !== -1) view.fill(1, start, end);
    at = end === -1 ? start + 1 : end;
  }
}

/** The {@link ignorableViews} view with whole terminal sequences and every hidden character left out. */
function withoutSequencesView(text: string): Uint8Array {
  const view = new Uint8Array(text.length);
  markSequences(text, view);
  for (const found of text.matchAll(HIDDEN_ANYWHERE)) view.fill(1, found.index, found.index + found[0].length);
  return view;
}

/**
 * `text` with every value hidden that has JSON escapes inside: a server that writes its error in ASCII sends a hidden
 * character as an escape, and the error is quoted as sent. The escapes are read only to find a value; all other text,
 * escapes included, stays as it is.
 */
function maskedAcrossEscapes(text: string, spellings: readonly string[]): string {
  return withSpansHidden(text, wholesAcrossEscapes(text, spellings));
}

/** Where {@link maskedAcrossEscapes} finds a value. */
function wholesAcrossEscapes(text: string, spellings: readonly string[]): Array<readonly [number, number]> {
  if (spellings.length === 0 || (!text.includes("\\") && text.search(ODD_BLANK) === -1)) return [];
  let plain = "";
  const from: number[] = [];
  const to: number[] = [];
  const take = (part: string, start: number, end?: number): void => {
    for (let index = 0; index < part.length; index += 1) { from.push(end === undefined ? start + index : start); to.push(end ?? start + index + 1); }
    plain += part;
  };
  let kept = 0;
  for (const escape of text.matchAll(JSON_ESCAPE)) {
    take(text.slice(kept, escape.index), kept);
    kept = escape.index + escape[0].length;
    take(escape[1] === undefined ? JSON_SHORT_ESCAPES[escape[2] ?? ""] ?? "" : String.fromCharCode(Number.parseInt(escape[1], 16)), escape.index, kept);
  }
  take(text.slice(kept), kept);
  const spans: Array<readonly [number, number]> = [];
  for (const view of [...ignorableViews(plain, isDisplaySkippable), withoutSequencesView(plain)]) {
    for (const blank of plain.matchAll(ODD_BLANK)) view[blank.index] = 1;
    const at: number[] = [];
    let compact = "";
    for (let index = 0; index < plain.length; index += 1) if (view[index] !== 1) { at.push(index); compact += plain.charAt(index); }
    for (const spelling of spellings) {
      if (spelling.length < 8) continue;
      for (let found = compact.indexOf(spelling); found !== -1; found = compact.indexOf(spelling, found + 1)) {
        spans.push([from[at[found] ?? 0] ?? 0, to[at[found + spelling.length - 1] ?? 0] ?? 0]);
      }
    }
  }
  return spans;
}

/** `text` with every whole occurrence of a spelling hidden, overlapping ones as one. */
function maskedWhole(text: string, spellings: readonly string[]): string {
  return withSpansHidden(text, wholesAsWritten(text, spellings));
}

/** Where {@link maskedWhole} finds a value. */
function wholesAsWritten(text: string, spellings: readonly string[]): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  let lower: string | undefined;
  for (const spelling of spellings) {
    if (spelling.length === 0 || spelling.length > text.length) continue;
    const folded = spelling.includes("%");
    const hay = folded ? (lower ??= text.toLowerCase()) : text;
    const needle = folded ? spelling.toLowerCase() : spelling;
    if (hay.length !== text.length) continue; // a character that grows in lower case: the exact spellings still match
    for (let found = hay.indexOf(needle); found !== -1; found = hay.indexOf(needle, found + 1)) spans.push([found, found + needle.length]);
  }
  return spans;
}

/** `text` with each span replaced by the placeholder, overlapping ones as one. */
function withSpansHidden(text: string, spans: Array<readonly [number, number]>): string {
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let kept = 0;
  let end = -1;
  for (const [from, to] of spans) {
    if (from > end || end === -1) out += `${text.slice(kept, from)}${REDACTED_PLACEHOLDER}`;
    end = Math.max(end, to);
    kept = end;
  }
  return out + text.slice(kept);
}

/** The spellings {@link maskExternalText} looks for in `text`: the environment's and the held ones, and the saved keys' when they may be read. */
function knownSpellingsFor(text: string, always: boolean, { isAnswer = false, onScreen = false }: Pick<MaskExternalTextOptions, "isAnswer" | "onScreen"> = {}): { readonly spellings: readonly string[]; readonly unreadable: boolean; readonly refused: boolean } {
  const refused = isHeldSecretAdmissionRefused(); // the list could not take a value: Omega's own words about it must still show
  let held = currentHeldSecretValues();
  if (onScreen) {
    const saved = new Set(currentHeldStoreSecretValues());
    held = held.filter((value) => saved.has(value) || !readsLikeOrdinaryText(value));
  }
  if (isAnswer) held = held.filter((value) => value.length >= (onScreen ? SCREEN_ANSWER_FLOOR : STORED_VALUE_FLOOR));
  const environment = spellingsOnce([...new Set([...shownEnvironmentValues(credentialEnvironmentValues(process.env, true), onScreen), ...held])], `${isAnswer} ${onScreen}`);
  const plain = isPrintableAsciiOnly(text) ? text : regExpReplace(text, HIDDEN_ANYWHERE, "");
  const boundary = always || hasCandidateRun(asLatin1Bytes(plain)) ? storeForSourceMasking() : { values: [], unreadable: false, spellings: peekSharedStore()?.spellings ?? [] };
  const stored = boundary.spellings.length > 0 ? utf8Once(boundary.spellings) : savedSpellingsOnce(boundary.values);
  return { spellings: stored.length === 0 ? environment : [...environment, ...stored], unreadable: boundary.unreadable, refused };
}

/** `text` with every run a key could be hidden, as the output boundary does for a store it could not read: used when the list of held values is not whole. */
function withLongRunsHidden(text: string): string {
  const mask = new OutputMaskStream({ always: [], triggers: [], gated: () => [], gatedFailClosed: () => true, placeholder: REDACTED_PLACEHOLDER });
  const out = mask.push(asLatin1Bytes(text)) + mask.flush();
  return mask.failure !== undefined ? REDACTED_PLACEHOLDER : Buffer.from(out, "latin1").toString("utf8");
}

/** Each keeps what it made of its last input: this runs for every piece of text the full screen shows. */
type SpellingsMemo = { readonly values: readonly string[]; readonly spellings: readonly string[] };
const environmentMemos = new Map<string, SpellingsMemo>();
let utf8Memo: { readonly from: readonly string[]; readonly spellings: readonly string[] } | undefined;

function spellingsOnce(values: readonly string[], use: string): readonly string[] {
  const memo = environmentMemos.get(use);
  if (memo !== undefined && memo.values.length === values.length && values.every((value, index) => value === memo.values[index])) return memo.spellings;
  const made: SpellingsMemo = { values, spellings: [...new Set(values.flatMap(outputSpellingsOf))] };
  environmentMemos.set(use, made);
  return made.spellings;
}

type ScreenOption = Pick<MaskExternalTextOptions, "onScreen">;

/** From this length on a saved value is hidden in an answer on the screen. */
const SCREEN_ANSWER_FLOOR = 12;

/** The environment values hidden in a text: on the screen not the ones that read like ordinary text. */
function shownEnvironmentValues(values: readonly string[], onScreen: boolean): readonly string[] {
  return onScreen ? values.filter((value) => !readsLikeOrdinaryText(value)) : values;
}

function savedSpellingsOnce(values: readonly string[]): readonly string[] {
  return values.length === 0 ? values : spellingsOnce(values, "saved"); // compared by value: each read of the store gives a new list
}

function utf8Once(bytes: readonly string[]): readonly string[] {
  if (utf8Memo?.from !== bytes) utf8Memo = { from: bytes, spellings: bytes.map((spelling) => Buffer.from(spelling, "latin1").toString("utf8")) };
  return utf8Memo.spellings;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { hiddenInNames, namingFields } from "./json-field-kinds.js";
import { readsLikeOrdinaryText } from "./readable-value.js";

/** What a string of a JSON value is: a whole field, a whole id, or a piece of a text that goes on in the next line. */
export type JsonText = "field" | "id" | "piece";

/**
 * From how many characters on a start of a known value is hidden at the end of such a string. A piece can be cut
 * anywhere, so every start counts. A field is whole: up to 3 characters are what a count, an exit code or a short word
 * has, and they tell nothing about a key. An id is random itself and is what a script joins records by, so 8.
 */
const JSON_START_FLOORS: Readonly<Record<JsonText, number>> = { piece: 1, field: 4, id: 8 };
const NAMES_AN_ID = /(?:^|_)ids?$|Ids?$/u;

/** The masker of {@link maskKnownSecretValuesInJson}: a whole known value is always hidden, a start of one by {@link JSON_START_FLOORS}. */
function jsonMasker(from: JsonText): { readonly text: (text: string, name?: string) => string; readonly holdsWhole: (text: string) => boolean } | undefined {
  const all = boundaryMasker(true);
  if (all === undefined) return undefined;
  const own = new Set(ownKeySpellings().map(asLatin1Bytes));
  const saved = own.size === 0 ? all : boundaryMasker(true, false, own);
  const whole = (text: string): string => withoutTextEnd(all(`${text}${COMPLETE_TEXT_END}`));
  return {
    text: (text, name) => {
      if (all(text) === text) return text;
      const floor = JSON_START_FLOORS[from === "field" && name !== undefined && regExpTest(NAMES_AN_ID, name) ? "id" : from];
      return saved === undefined ? whole(text) : completeTextMasked(saved, whole(text), floor);
    },
    holdsWhole: (text) => whole(text) !== text
  };
}

function withoutTextEnd(text: string): string {
  return regExpReplace(text, / $/u, "");
}

/** The values of Omega's own key files. They are random and nobody types them, so only a whole one is hidden and never a start of one. */
function ownKeySpellings(): string[] {
  return ownKeyFileValues().flatMap((value) => outputSpellingsOf(value));
}

/** One text that comes in pieces, with the values of `secrets` hidden, and of Omega's own keys only whole ones. */
export function pieceMasker(secrets: { readonly spellings: readonly string[]; readonly unreadable: boolean }): { push(piece: string): string; flush(): string } {
  const own = new Set(ownKeySpellings());
  const stream = (always: readonly string[], unreadable: boolean): OutputMaskStream =>
    new OutputMaskStream({ always, triggers: [], gated: () => [], gatedFailClosed: () => unreadable, placeholder: REDACTED_PLACEHOLDER });
  const saved = stream(secrets.spellings.filter((spelling) => !own.has(spelling)), secrets.unreadable);
  if (own.size === 0) return saved;
  const whole = stream([...own], false);
  return {
    push: (piece) => whole.push(saved.push(piece)),
    flush: () => withoutTextEnd(whole.push(`${saved.flush()}${COMPLETE_TEXT_END}`) + whole.flush())
  };
}

/** Where the word at `at` starts: after a space or a double quote. Tabs and line ends can stand inside a value, so they end no word. */
function wordStart(text: string, at: number): number {
  let start = at;
  while (start > 0 && text[start - 1] !== " " && text[start - 1] !== '"') start -= 1;
  return start;
}

/** From this many characters on, the start of a value at the end of a line that Omega composed is masked. */
const WHOLE_LINE_PREFIX_FLOOR = 8;

/**
 * {@link maskForDisplay} for a line that Omega composed and holds whole. Its end is no cut, so a few last characters that happen to start a saved value
 * stay (`call_cli_2`, with a key that begins with "2"); a whole value, and a start of {@link WHOLE_LINE_PREFIX_FLOOR} characters or more, is masked. For
 * text that a tool, a model, a stream or a limit may have cut, use {@link maskForDisplay}.
 */
export function maskWholeLine(line: string): string {
  try {
    return completeTextMasked(cutTextMasker(line).mask, line, WHOLE_LINE_PREFIX_FLOOR);
  } catch {
    reportOutputMaskError();
    return REDACTED_PLACEHOLDER;
  }
}
import { ownKeyFileValues } from "./connect/stored-secret-values.js";

/**
 * A variable's name: one that is set, or one written as names are and unlike a key. `MY_KEY_20260101` and `hf_token` are
 * names; a part in which digits and letters change places three times is not (`PK_LIVE_51H8X2K9Q7R3`).
 */
export function isVariableNameNotKey(name: string): boolean {
  if (!isEnvironmentVariableName(name)) return false;
  if (ownField(process.env, name) !== undefined) return true;
  if (/(?:\d+[A-Za-z]+){2}\d/u.test(name)) return false;
  return (
    /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u.test(name) ||
    /(?:key|token|secret)$/iu.test(name) ||
    !mayBeKeyValue(name)
  );
}

import { mayBeKeyValue } from "./chat/credential-value.js";
import { ownField } from "./own-fields.js";
