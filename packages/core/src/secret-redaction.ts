import { isAuthUserFieldName } from "./sensitive-field-names.js";
import { createHash } from "node:crypto";
import { redactFindings, SECRET_AND_PII_DETECTORS, type GuardFinding } from "@omega/memory/guards"; import { ANY_KEY, KEY_BEHIND_A_WORD, KEY_START, KEY_STARTS, NAMED_KEYS, WRITTEN_SIGN } from "./secret-key-starts.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * One redaction rule for every rendering of a secret.
 *
 * A secret that a command sends over the wire is legitimate; a secret PRINTED
 * into a terminal, a captured automation log or a saved trace file is a leak that
 * outlives the command. Rendering is therefore a boundary: the stored and
 * transmitted value stays intact, and everything a human or a log ever sees is
 * either a placeholder or a fingerprint.
 *
 * A fingerprint is the truncated SHA-256 of the value. It lets an operator check
 * that two configurations carry the same token, and that a rotation took effect,
 * without the value being recoverable from the transcript.
 */
export const REDACTED_PLACEHOLDER = "[redacted]" as const;

export type SecretRedactionMode = "placeholder" | "fingerprint";

export interface SecretRedactionOptions {
  /** `fingerprint` renders `[redacted:sha256:xxxxxxxxxxxx]`; `placeholder` renders `[redacted]`. */
  readonly mode?: SecretRedactionMode;
  /** Extra field names to treat as secret, in addition to the built-in rules. */
  readonly additionalSensitiveKeys?: readonly string[];
  /**
   * Also mask well-known token shapes ({@link SECRET_VALUE_PATTERNS}) wherever they appear in a
   * string, under any key and inside free text. Only the matched token is replaced; the rest of the
   * text stays readable.
   *
   * @default true
   */
  readonly scanValues?: boolean;
}

/** The class of a token shape, as {@link secretValueShape} names it. */
export type SecretShapeClass =
  | "private-key" | "openai-key" | "anthropic-key" | "github-token" | "stripe-key" | "aws-access-key-id" | "huggingface-token"
  | "slack-token" | "google-api-key" | "groq-key" | "xai-key" | "fireworks-key" | "together-key" | "bedrock-key" | "tavily-key"
  | "pinecone-key" | "e2b-key" | "daytona-key" | "json-web-token";

/** One named token shape: its class and the bounded pattern (a provider prefix plus a minimum body length and charset). */
interface SecretValueShape { readonly shape: SecretShapeClass; readonly pattern: RegExp }

/**
 * Token shapes masked inside any string value, whatever its key, each under the class a caller can name. High-confidence shapes
 * only (a provider prefix plus a long body, a JWT, a PEM private-key block), because a false positive hides text an operator
 * needs to read. {@link SECRET_VALUE_PATTERNS} is this table's patterns, so the masking and the classifier cannot drift.
 */
const SECRET_VALUE_SHAPES: readonly SecretValueShape[] = Object.freeze([
  // PEM private-key block, whole.
  { shape: "private-key", pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/ },
  // OpenAI / Anthropic style keys: sk-..., sk-proj-..., sk-ant-... (`secretValueShape` names an `sk-ant-` match anthropic-key).
  { shape: "openai-key", pattern: /\bsk-(?<!\bsk-(?:[A-Za-z0-9]+-)*?sk-)(?:[A-Za-z0-9]+-)*[A-Za-z0-9_]{20,}\b/ },
  // GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_, and fine-grained github_pat_.
  { shape: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  // Stripe live and restricted keys and webhook secrets.
  { shape: "stripe-key", pattern: /\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/ },
  // AWS access key ids.
  { shape: "aws-access-key-id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // Hugging Face, Slack and Google API keys.
  { shape: "huggingface-token", pattern: /\bhf_[A-Za-z0-9]{30,}\b/ },
  { shape: "slack-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { shape: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}(?:\b|(?![A-Za-z0-9]))/ },
  // Keys of vendors Omega routes or integrates, by their documented prefixes: Groq, xAI, Fireworks (a body that is
  // not all lowercase, so a `fw_` identifier survives), Together, a Bedrock API key (bearer), Tavily, Pinecone,
  // E2B and Daytona. Unprefixed keys (Cohere, Brave, LiveKit) have no shape: pass their values instead.
  { shape: "groq-key", pattern: /\bgsk_[A-Za-z0-9]{40,}\b/ },
  { shape: "xai-key", pattern: /\bxai-[A-Za-z0-9]{40,}\b/ },
  { shape: "fireworks-key", pattern: /\bfw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}\b/ },
  { shape: "together-key", pattern: /\btgp_v1_[A-Za-z0-9_-]{20,}/ },
  { shape: "bedrock-key", pattern: /\bABSK[A-Za-z0-9+/]{40,}={0,2}/ },
  { shape: "tavily-key", pattern: /\btvly-[A-Za-z0-9-]{20,}/ },
  { shape: "pinecone-key", pattern: /\bpcsk_[A-Za-z0-9_]{20,}/ },
  { shape: "e2b-key", pattern: /\be2b_[a-f0-9]{20,}\b/ },
  { shape: "daytona-key", pattern: /\bdtn_[a-f0-9]{20,}\b/ },
  // JSON Web Tokens: three base64url segments, the first two starting with an encoded `{"`.
  { shape: "json-web-token", pattern: /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ }
]);

/**
 * Token shapes masked inside any string value, whatever its key: the patterns of the named shape table, and of the keys that are
 * known by their beginning (secret-key-starts.ts).
 *
 * The list is frozen and its patterns are not global, so `pattern.test(text)` is stateless and safe
 * to call from your own code; `redactSecretValuesInText` builds its own global copies.
 */
export const SECRET_VALUE_PATTERNS: readonly RegExp[] = Object.freeze([...SECRET_VALUE_SHAPES.map(({ pattern }) => pattern), ...KEY_STARTS.map(({ pattern }) => new RegExp(pattern))]);

/**
 * The class of the first token shape in `text`, or undefined when none matches. Each class is a bounded provider pattern (a prefix
 * plus a minimum body length and charset), so prose that only mentions a prefix (`sk-learn`, "the sk- prefix", `ghp_ tokens`)
 * is not a match. The answer is the class alone: it never carries any part of the matched text.
 *
 * @param text - Any text.
 * @returns The class of the first shape in the table's order that matches, or undefined.
 */
export function secretValueShape(text: string): SecretShapeClass | undefined {
  for (const { shape, pattern } of SECRET_VALUE_SHAPES) {
    const match = regExpExec(pattern, searchedPart(text, pattern));
    if (match === null) continue;
    return shape === "openai-key" && match[0].startsWith("sk-ant-") ? "anthropic-key" : shape;
  }
  return KEY_STARTS.find(({ start, pattern, shape }) => shape !== undefined && text.includes(start) && regExpExec(new RegExp(pattern), text) !== null)?.shape as SecretShapeClass | undefined;
}

/** Global copies of `SECRET_VALUE_PATTERNS` for `String.replace`, which resets their `lastIndex`. */
const GLOBAL_SECRET_VALUE_PATTERNS: readonly RegExp[] = SECRET_VALUE_SHAPES.map(
  ({ pattern }) => new RegExp(pattern.source, `${pattern.flags}g`)
);
const GLOBAL_KEY_STARTS = KEY_STARTS.map(({ start, pattern }) => ({ start, pattern: new RegExp(pattern, "g") }));

/**
 * Replace every {@link SECRET_VALUE_PATTERNS} match in a string with the redaction marker.
 *
 * @param text - Any text.
 * @param mode - `placeholder` (default) or `fingerprint` of each matched token.
 * @returns The text with each token masked, or the same text when nothing matched.
 */
export function redactSecretValuesInText(text: string, mode: SecretRedactionMode = "placeholder"): string {
  const out = redactKeys(redactWholeKeys(text, WHOLE_KEYS, mode), mode);
  const signs = regExpMatchAll(out, WRITTEN_SIGN);
  if (signs.length === 0) return redactKeysBehindWords(out, mode);
  // Read once more from each key on: there it stands at the beginning of a word.
  let read = "", from = 0;
  for (const sign of signs) {
    const end = sign.index + sign[0].length;
    read += redactKeys(out.slice(from, end), mode);
    from = end;
  }
  return redactKeysBehindWords(read + redactKeys(out.slice(from), mode), mode);
}

function redactKeys(text: string, mode: SecretRedactionMode): string {
  let out = text;
  const starts = new Set(regExpMatchAll(out, KEY_START).map(([start]) => start));
  if (starts.size > 0) for (const { start, pattern } of GLOBAL_KEY_STARTS) {
    if (starts.has(start)) out = replaceSecretShape(out, pattern, (match) => redactedSecretMarker(match, mode));
  }
  for (const pattern of GLOBAL_SECRET_VALUE_PATTERNS) {
    out = replaceSecretShape(out, pattern, (match) => redactedSecretMarker(match, mode));
  }
  return out;
}

/** Options for {@link isSensitiveSecretFieldName}. */
export interface SensitiveSecretFieldNameOptions {
  /**
   * Whether a name that contains "passphrase" counts (default true). The collectors of environment values say so either way, and
   * collect exactly the variables they collected before: names such as `DB_PASS` and `X-Auth` count only where this is left out.
   */
  readonly passphrase?: boolean;
}

/**
 * Field names that carry secret material. Matching is on a normalized name so
 * `push_token`, `pushToken` and `PUSH-TOKEN` are all caught.
 */
export function isSensitiveSecretFieldName(
  key: string,
  additional: readonly string[] = [],
  options: SensitiveSecretFieldNameOptions = {}
): boolean {
  const normalized = normalizeFieldName(key);
  if (additional.some((candidate) => normalizeFieldName(candidate) === normalized)) {
    return true;
  }
  if (isSecretReferenceFieldName(key)) {
    return false;
  }
  return normalized.includes("secret")
    || normalized.includes("password")
    || (options.passphrase !== false && normalized.includes("passphrase"))
    || normalized.includes("token")
    || normalized.includes("apikey")
    || normalized.includes("credentialvalue")
    // `credentials` carries auth material; `credentialResolution` / `credentialRefs`
    // are evidence about a credential and must stay readable.
    || normalized === "credentials"
    || normalized === "authorization"
    || normalized === "proxyauthorization"
    || normalized === "cookie"
    || normalized === "setcookie" || normalized === "cookies" || isKeyMaterialName(normalized) || (options.passphrase === undefined && isCredentialName(key, normalized));
}

/**
 * Names that mention a secret without carrying one: `secretRef` points at a
 * secret, `credentialRefs` lists ids. Redacting these would destroy the audit
 * trail while protecting nothing.
 */
export function isSecretReferenceFieldName(key: string): boolean {
  if (!isPlainNameSpelling(key)) return false; // read as written: `secret(ref)` and `password:ref` make no reference
  const normalized = normalizeFieldName(key);
  return isReferenceEnding(key)
    || normalized === "secretresolution"
    || normalized === "secretresolutionevidence";
}

/** Truncated SHA-256 of a value, stable across processes. */
export function secretFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

/** How a redacted value renders. */
export function redactedSecretMarker(value: JsonValue, mode: SecretRedactionMode): string {
  if (mode === "placeholder" || typeof value !== "string" || value.length === 0) {
    return REDACTED_PLACEHOLDER;
  }
  return `[redacted:sha256:${secretFingerprint(value)}]`;
}

/**
 * Redacts every sensitive field anywhere in a JSON value. Returns a new value.
 *
 * Only SCALAR leaves are redacted, and arrays and objects keep their shape. Below a secret name every string is masked at any
 * depth (`apiKeys: ["…"]`, `token: { value }`), except in fields that describe a credential or name its owner: an A2A agent
 * card declares `securitySchemes: { apiKey: { type, name, in } }`, which carries no secret at all and stays readable. A pair
 * held as data (`{ name: "DB_PASSWORD", value }`, or a `["X-Api-Key", value]` item of a list) masks its value by its name. A
 * yes, a no and a count of tokens stay too. With `scanValues: false`, for a reader that works with the value, such as a model
 * with a tool result, only a scalar right under a name that says it holds a secret is masked.
 */
export function redactSecretsInJsonValue(
  value: JsonValue,
  options: SecretRedactionOptions = {},
  key?: string
): JsonValue {
  const mode = options.mode ?? "placeholder"; if (options.scanValues !== false) return redactJsonTree(value, options, key, 0);
  const additional = options.additionalSensitiveKeys ?? [];
  const normalized = toJsonRepresentation(value);
  // The decoded auth user is personal data as a whole: its subtree is withheld, containers included.
  if (key !== undefined && isAuthUserFieldName(key)) return REDACTED_PLACEHOLDER;
  if (key !== undefined && isScalarLeaf(normalized) && saysSecretAsWritten(key, additional)) {
    if (holdsNoSecret(key, normalized, additional)) return normalized;
    return redactedSecretMarker(normalized, mode);
  }
  if (Array.isArray(normalized)) {
    return normalized.map((item) => redactSecretsInJsonValue(item, options));
  }
  if (normalized !== null && typeof normalized === "object") {
    return Object.fromEntries(Object.entries(normalized).map(([itemKey, itemValue]) => [
      itemKey,
      redactSecretsInJsonValue(itemValue as JsonValue, options, itemKey)
    ])) as JsonObject;
  }
  // A shape in a string is left to the reader, who names what was found in it. Everything that is sent or stored is
  // read by redactJsonTree, at the end of this file.
  //
  return normalized;
}

/** A secret is a scalar. Containers are walked, never blanked. */
function isScalarLeaf(value: JsonValue): boolean {
  return value === null || typeof value !== "object";
}

/**
 * Renders a value the way `JSON.stringify` would before walking it, so a value
 * carrying its own serialization (a Date, or anything with `toJSON`) is not
 * flattened to `{}` by an `Object.entries` walk.
 */
function toJsonRepresentation(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const candidate = value as { toJSON?: () => JsonValue };
  return typeof candidate.toJSON === "function" ? candidate.toJSON() : value;
}

export function redactSecretsInJsonObject<T extends JsonObject | undefined>(
  value: T,
  options: SecretRedactionOptions = {}
): T {
  if (value === undefined) {
    return value;
  }
  return redactSecretsInJsonValue(value, options) as T;
}

/**
 * Redacts an arbitrary renderable payload. Values that are not JSON (undefined
 * members, class instances) are passed through structurally by the JSON round
 * trip the CLI performs anyway when it prints.
 */
export function redactSecretsForRendering<T>(value: T, options: SecretRedactionOptions = {}): T {
  return redactSecretsInJsonValue(value as unknown as JsonValue, options) as unknown as T;
}

/**
 * The plain form of names seen before. A chat asks about every variable of its environment several times for each message,
 * and about the same few fields in every record that it writes.
 */
const plainNames = new Map<string, string>();
const PLAIN_NAMES_KEPT = 2_000;
const LONGEST_NAME_KEPT = 64;

function normalizeFieldName(key: string): string {
  const known = plainNames.get(key);
  if (known !== undefined) return known;
  const plain = regExpReplace(key.normalize("NFKD"), /[^\p{L}\p{N}]+/gu, "").toLowerCase();
  if (key.length <= LONGEST_NAME_KEPT) {
    if (plainNames.size >= PLAIN_NAMES_KEPT) plainNames.clear();
    plainNames.set(key, plain);
  }
  return plain;
}

/** Credentials inside a URL (`scheme://user:pass@host`); {@link redactSecretsInText} applies it with {@link redactUrlUserinfo}. */
const URL_USERINFO_RULE = /([a-z](?<![a-z][a-z0-9+.-]*?[a-z])[a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi;

// Created on first use, not while this module evaluates: the own-fields import is at the end of this file
// (scripts/check-late-imports.mjs). Each tester is still made once, from the methods own-fields captured at load.
let urlSchemeCharTest: ((value: string) => boolean) | undefined;
let urlSchemeStartTest: ((value: string) => boolean) | undefined;
let whitespaceTest: ((value: string) => boolean) | undefined;
const isUrlSchemeChar = (value: string): boolean => (urlSchemeCharTest ??= regExpTester(/[a-z0-9+.-]/i))(value);
const isUrlSchemeStart = (value: string): boolean => (urlSchemeStartTest ??= regExpTester(/[a-z]/i))(value);
const isWhitespace = (value: string): boolean => (whitespaceTest ??= regExpTester(/\s/))(value);

/**
 * The same replacement as `text.replace(URL_USERINFO_RULE, "$1[redacted]@")`, in linear time. The regular expression
 * retries a long run of scheme characters from every position (about 1 s for 40,000 characters);
 * this finds each `://` and reads the scheme backwards from it and the userinfo forwards: the scheme starts at the
 * first letter of the run of scheme characters before `://` (not before the end of the previous match), and the
 * userinfo is the longest run of characters other than `/`, `@` and whitespace after it, which must be followed by `@`.
 */
function redactUrlUserinfo(text: string): string {
  let out = "", ends: readonly number[] | undefined; // where the strings of the JSON in it end: a login goes over none of these
  let kept = 0;
  for (let colon = text.indexOf("://"); colon !== -1; colon = text.indexOf("://", colon + 1)) {
    let start = colon;
    while (start > kept && isUrlSchemeChar(text[start - 1]!)) start -= 1;
    while (start < colon && !isUrlSchemeStart(text[start]!)) start += 1;
    if (start === colon) continue;
    let end = colon + 3;
    while (end < text.length && text[end] !== "/" && text[end] !== "@" && !isWhitespace(text[end]!)) end += 1;
    if (end === colon + 3 || text[end] !== "@" || isPlainUserinfo(text.slice(start, colon), text.slice(colon + 3, end)) || (text.slice(colon, end).includes('"') && (ends ??= jsonStringEnds(text, userinfoReader(text))).some((at) => at > colon && at < end))) continue;
    out += `${text.slice(kept, colon + 3)}${REDACTED_PLACEHOLDER}@`;
    kept = end + 1;
    colon = end;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * High-confidence secret shapes for FREE TEXT, where there is no field name to judge by: a key
 * pasted into a prompt, a bearer header echoed by a tool, credentials inside a URL or its query. Conservative
 * on purpose, so ordinary prose and code (`token: string`) survive.
 */
export const SECRET_TEXT_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [URL_USERINFO_RULE, `$1${REDACTED_PLACEHOLDER}@`],
  [/(Authorization:\s*)(Bearer|Basic)\s+["']?[^\s"'`\\]+/gi, `$1$2 ${REDACTED_PLACEHOLDER}`],
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g, `$1${REDACTED_PLACEHOLDER}`],
  [/((?:api[_-]?key|secret|token|password|passwd|access[_-]?key)=)[^&\s"']+/gi, `$1${REDACTED_PLACEHOLDER}`],
  // A bare `key=` only as a URL query parameter (Google's `?key=AIza…`), so `key=value` in prose survives.
  [/([?&]key=)[^&\s"'#]+/gi, `$1${REDACTED_PLACEHOLDER}`],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED_PLACEHOLDER],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, REDACTED_PLACEHOLDER],
  [/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{16,}\b/g, REDACTED_PLACEHOLDER],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED_PLACEHOLDER],
  [/\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g, REDACTED_PLACEHOLDER],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED_PLACEHOLDER],
  [/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g, "[redacted private key]"]
];

/** A PEM private-key block's BEGIN and END lines, in the grammar of the block rule above. */
const PRIVATE_KEY_BEGIN = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_END = /-----END (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_MARKER = "[redacted private key]";
/** The length of a key-body window: a run of this many characters of a key body is masked wherever it appears. */
const KEY_BODY_WINDOW = 8;
/** At most this much of one block's body is read: longer than any standard PEM private key. */
const KEY_BODY_MAX_CHARS = 16_384;

/**
 * Every window of {@link KEY_BODY_WINDOW} characters of every private-key body in `text`. Each BEGIN line starts a
 * body, which runs to the first END line after it, the next BEGIN line, or {@link KEY_BODY_MAX_CHARS} characters,
 * whichever comes first, so a stray BEGIN line (with no END, or far from one) cannot hide a later key's body. The
 * bodies do not overlap and the END lines are found in one pass, so this is linear in `text`.
 */
function privateKeyBodyWindows(text: string): Set<string> {
  const windows = new Set<string>();
  if (!text.includes("PRIVATE KEY")) return windows;
  const begins: Array<readonly [number, number]> = [];
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  for (let begin = regExpExec(PRIVATE_KEY_BEGIN, text); begin !== null; begin = regExpExec(PRIVATE_KEY_BEGIN, text)) {
    begins.push([begin.index, begin.index + begin[0].length]);
  }
  const ends: number[] = [];
  PRIVATE_KEY_END.lastIndex = 0;
  for (let end = regExpExec(PRIVATE_KEY_END, text); end !== null; end = regExpExec(PRIVATE_KEY_END, text)) ends.push(end.index);
  let nextEnd = 0;
  for (let index = 0; index < begins.length; index += 1) {
    const bodyStart = begins[index]![1];
    while (nextEnd < ends.length && ends[nextEnd]! < bodyStart) nextEnd += 1;
    const bodyEnd = Math.min(
      nextEnd < ends.length ? ends[nextEnd]! : text.length,
      index + 1 < begins.length ? begins[index + 1]![0] : text.length,
      bodyStart + KEY_BODY_MAX_CHARS
    );
    for (let at = bodyStart; at + KEY_BODY_WINDOW <= bodyEnd; at += 1) windows.add(text.slice(at, at + KEY_BODY_WINDOW));
  }
  return windows;
}

/**
 * `out` with every run of characters covered by a key-body window replaced by one `[redacted private key]`. It only
 * replaces text, so whatever `out` already masked stays masked. One pass over `out`.
 */
function sweepPrivateKeyBodies(out: string, windows: ReadonlySet<string>): string {
  if (windows.size === 0 || out.length < KEY_BODY_WINDOW) return out;
  let result = "";
  let kept = 0;
  let runEnd = -1;
  let runStart = -1;
  for (let at = 0; at + KEY_BODY_WINDOW <= out.length; at += 1) {
    if (!windows.has(out.slice(at, at + KEY_BODY_WINDOW))) continue;
    if (at > runEnd) {
      if (runStart !== -1) {
        result += out.slice(kept, runStart) + PRIVATE_KEY_MARKER;
        kept = runEnd;
      }
      runStart = at;
    }
    runEnd = at + KEY_BODY_WINDOW;
  }
  if (runStart === -1) return out;
  return result + out.slice(kept, runStart) + PRIVATE_KEY_MARKER + out.slice(runEnd);
}

/** `passphrase=` and its value, to the next space, quote, `&`, `;` or `,` (applied last by {@link redactSecretsInText}). */
const PASSPHRASE_ASSIGNMENT = /(passphrase=)[^&\s"';,]+/gi;

/** Options for {@link redactSecretsInText}. */
export interface SecretTextRedactionOptions {
  /**
   * Exact secret values to replace wherever they appear, such as the values of the process's own
   * credential variables. Values shorter than 8 characters are ignored so common words survive.
   */
  readonly values?: readonly string[];
}

/**
 * Redacts secrets inside free text: every exact value in `options.values`, then every shape in
 * {@link SECRET_TEXT_REDACTION_RULES}; last, any run of a private-key body found in the input that is still in the
 * result. Returns a new string; the input is unchanged. A value that only stands for a secret stays: a variable, a
 * placeholder such as `your-key-here`, a type or a look-up in code (secret-text-values.ts).
 */
export function redactSecretsInText(text: string, options: SecretTextRedactionOptions = {}): string {
  const rules = (part: string): string => redactByRules(part, options);
  return isOnCard(options) ? rules(text) : withValuesToTheirEnd(text, (part) => withWholeValues(part, REDACTED_PLACEHOLDER, rules), options);
}

/** A card for a yes, where the person has to see all that the line does (shown-secrets.ts of cli). */
const isOnCard = (options: object): boolean => ownField(options as { readonly onCard?: unknown }, "onCard") === true;

function redactByRules(text: string, options: SecretTextRedactionOptions): string {
  let out = text;
  const values = [...new Set(ownField(options, "values") ?? [])]
    .filter((value) => value.length >= 8)
    .sort((a, b) => b.length - a.length);
  for (const value of values) {
    out = replaceLiteralSecret(out, value); // no String-separator Symbol.split/replace dispatch
  }
  for (const [pattern, replacement] of SECRET_TEXT_REDACTION_RULES) {
    if (pattern === FIRST_KEY_RULE) out = redactWholeKeys(out, WHOLE_KEYS_IN_TEXT, "placeholder"); // A rule that keeps a name in front of the value keeps a value that only stands for the secret, too.
    out = pattern === URL_USERINFO_RULE ? redactUrlUserinfo(out) : replaceSecretShape(out, pattern, replacement.startsWith("$1") ? maskNamedValue : replacement);
  }
  // The shared token shapes (JWT, Slack, ASIA session keys, fine-grained GitHub tokens) the rules above lack.
  out = redactSecretValuesInText(out);
  // Unprefixed credentials next to a secret-like name (`"client_secret": "..."`, `aws_secret_access_key = ...`),
  // and on a command line, after the name or flag and a space (`aws_secret_access_key <value>`, `--password <value>`).
  const named = [
    ...assignedValueFindings(out),
    ...commandLineSecretFindings(out)
  ];
  if (named.length > 0) {
    const byStart = new Map(named.flatMap((finding) => (finding.span === undefined ? [] : [[finding.span.start, finding] as const])));
    out = redactFindings(out, [...byStart.values()]);
  }
  out = maskPlacedSecrets(out, REDACTED_PLACEHOLDER);
  // passphrase= runs LAST: everything the rules above mask (a PEM block, a generated value
  // after a name, a --password argument) is masked before it, so a passphrase value read too far can only mask more,
  // never hide a credential from those rules.
  out = regExpReplace(out, PASSPHRASE_ASSIGNMENT, maskNamedValue);
  // A private key the steps above leave visible (a name rule took its BEGIN line, a known
  // value overlapped it, or it has no END line) is masked by its body, found in the INPUT. This step only replaces
  // text, so it never unmasks what the steps above masked.
  out = sweepPrivateKeyBodies(out, privateKeyBodyWindows(text));
  // Last of all: a value goes whole.
  return isOnCard(options) ? out : maskAroundMarks(out);
}

/**
 * A secret-like name or flag, then spaces or tabs on the same line, then (looked ahead, not consumed, so
 * a value that is itself a name is scanned again) a value: the command-line form of an assignment.
 */
const COMMAND_LINE_SECRET = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(-{0,2}[A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credential|tokens?(?![a-z])|_tokens?)[A-Za-z0-9_.-]{0,128})([ \t]+)` +
    String.raw`(?=(["']?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})\3(?![A-Za-z0-9+/_.~!@#$%^&*=-]))`,
  "gi"
);

/**
 * Unprefixed credentials on a command line: `aws configure set aws_secret_access_key <value>`, `--password
 * <value>`. Each candidate is judged by the same detector as `name=value`, so both forms agree on what a
 * secret looks like (a high-entropy value with a digit; not a path, a limit or a placeholder).
 */
function commandLineSecretFindings(text: string): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const match of regExpMatchAll(text, COMMAND_LINE_SECRET)) {
    const [whole, name, , quote, value] = match;
    if (match.index === undefined || name === undefined || value === undefined) continue;
    const asAssignment = `${regExpReplace(name, /^-+/, "")}=${value}`;
    if (assignedValueFindings(asAssignment).length === 0) continue;
    const start = match.index + whole.length + (quote ?? "").length;
    findings.push({ detector: "secret.assigned-value", class: "secret", span: { start, end: start + value.length }, redactedPreview: `…(${value.length} chars)` });
  }
  return findings;
}

// Through the RegExp.prototype methods captured at load (no-proto-reads regexp-decision). Imported last so the
// cited lines above keep their numbers.
import { regExpExec, regExpMatchAll, regExpReplace, regExpTest, regExpTester, splitLiteral } from "./own-fields.js"; import { replaceSecretShape, searchedPart } from "./private-key-blocks.js";


// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { ownField } from "./own-fields.js";
import { isPlainUserinfo, isStandIn, maskAroundMarks, maskPlacedSecrets, maskValue, neverLess, showsMoreThan, withWholeValues } from "./secret-text-values.js";

const maskNamedValue = (match: string): string => maskValue(match, REDACTED_PLACEHOLDER);

const literalApply = Reflect.apply;
const literalIndexOf = String.prototype.indexOf;
const literalSlice = String.prototype.slice;
/** Capturing split is insufficient: the separator's mutable Symbol.split would still be consulted. */
function replaceLiteralSecret(text: string, value: string): string {
  if (value.length === 0) return text;
  let out = "";
  let kept = 0;
  for (let at = literalApply(literalIndexOf, text, [value, kept]) as number; at !== -1;
    at = literalApply(literalIndexOf, text, [value, kept]) as number) {
    out += (literalApply(literalSlice, text, [kept, at]) as string) + REDACTED_PLACEHOLDER;
    kept = at + value.length;
  }
  return kept === 0 ? text : out + (literalApply(literalSlice, text, [kept]) as string);
}

let keyMaterialTest: ((value: string) => boolean) | undefined;
/**
 * Key material named by its use, on a normalized name: `privateKey`, `signing_key`, `ENCRYPTION_KEY`, `hmacKeyHex`. The
 * name ends at the key or its encoding, so a name that only points at a key (`publicKey`, `privateKeyId`,
 * `signingKeyPath`, `accessKeyId`) stays readable. Added at the end so the cited lines above keep their numbers.
 */
function isKeyMaterialName(normalized: string): boolean {
  keyMaterialTest ??= regExpTester(/(?:private|signing|encryption|decryption|access|session|master|hmac)keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?$/);
  return keyMaterialTest(normalized);
}

/**
 * What `scanSecretsAndPii` finds with its assigned-value detector, without running the others (cards, emails, phone numbers,
 * key prefixes): each detector reads the text on its own, and nothing here uses what the others find. Added at the end so the
 * cited lines above keep their numbers.
 */
function assignedValueFindings(text: string): GuardFinding[] {
  return SECRET_AND_PII_DETECTORS.filter((detector) => detector.id === "secret.assigned-value").flatMap((detector) => [...detector.scan(text)]);
}

/**
 * A value that cannot be a secret although the built-in rules know the name of its field: `readsSecrets: false`, and a count
 * such as `inputTokens: 1200`. Any other number may be a PIN, a one-time code or a numeric password, and `null` stays masked:
 * it would tell that there is none. A field that the caller named is masked whatever it holds, as the caller means its value.
 * Declared last so the lines above keep their numbers.
 */
function holdsNoSecret(key: string, value: JsonValue, named: readonly string[]): boolean {
  const name = normalizeFieldName(key);
  if (named.some((one) => normalizeFieldName(one) === name)) return false;
  return typeof value === "boolean" || (typeof value === "number" && isCountOfTokens(name));
}
/** `tokens`, `totalTokens`, `cacheReadInputTokens`: what models are measured in. `backupTokens` and `otpTokens` are codes. */
function isCountOfTokens(name: string): boolean {
  countOfTokensTest ??= regExpTester(
    /^(?:input|output|total|prompt|completion|cached?|read|write|creation|reasoning|thinking|max|min|context|window|budget|used|left|remaining|estimated|est|engage|limit|available|actual|billed|(?:un)?reserved?|default|target|trigger|floor|cap|current|reported|suggested|projected|saved|folded|mean|history|content|text|audio|image|prediction|accepted|rejected)*tokens$/
  );
  return countOfTokensTest(name);
}
let countOfTokensTest: ReturnType<typeof regExpTester> | undefined;

const BEHIND_A_WORD = new RegExp(KEY_BEHIND_A_WORD, "g");
/** The keys straight behind a word. Last: inside another key a piece can look like one, and all the others are masked by now. */
function redactKeysBehindWords(text: string, mode: SecretRedactionMode): string {
  return hasLongTokenRun(text) && hasKeyBehindWordCandidate(text) ? regExpReplace(text, BEHIND_A_WORD, (key) => redactedSecretMarker(key, mode)) : text;
}

/**
 * Every form of a key in one pattern. A long key can hold what looks like another one (`hvs.…-hf_…`, `ya29.…-sk-…`), and a rule that
 * reads the text for that form alone takes the piece out: what is left is no longer as long as its own form asks for, and stays
 * readable. One pattern finds the key that begins first, whole, so it runs in front of the rules that read form by form.
 */
const isPrivateKeyBlock = ({ source }: RegExp): boolean => source.includes("PRIVATE KEY");
const wholeKeys = (more: readonly RegExp[]): RegExp =>
  new RegExp([ANY_KEY, ...[...more, ...SECRET_VALUE_PATTERNS].filter((one) => !isPrivateKeyBlock(one)).map(({ source }) => source)].join("|"), "g");
const WHOLE_KEYS = wholeKeys([]);
/** The rules for free text that look for a key by its form; those in front of them go by the name before a value. */
const KEY_RULES = SECRET_TEXT_REDACTION_RULES.filter(([, replacement]) => !replacement.startsWith("$1")).map(([pattern]) => pattern);
const FIRST_KEY_RULE = KEY_RULES[0];
const WHOLE_KEYS_IN_TEXT = wholeKeys(KEY_RULES);
/** Inside a key a word begins only behind such a sign. Where no form fits there, no key holds another: a quick look for every ordinary text. */
const heldKeys = ({ source }: RegExp): ((text: string) => boolean) => regExpTester(new RegExp(`(?<=[+/.-])(?:${source})`));
const holdsAnother = new Map([WHOLE_KEYS, WHOLE_KEYS_IN_TEXT].map((keys) => [keys, heldKeys(keys)] as const));
function redactWholeKeys(text: string, keys: RegExp, mode: SecretRedactionMode): string {
  if (!mayHoldAnotherKey(keys, text)) return text;
  const hide = (part: string): string => regExpReplace(part, keys, (key) => redactedSecretMarker(key, mode));
  let read = "", from = 0;
  // From each key behind a written sign on, as redactSecretValuesInText reads: there it stands at the beginning of a word.
  for (const sign of regExpMatchAll(text, WRITTEN_SIGN)) {
    const end = sign.index + sign[0].length;
    read += hide(text.slice(from, end));
    from = end;
  }
  return read + hide(text.slice(from));
}

// Below: secrets that stand below a name, in pairs, in lists, in YAML and in JSON held as text, and values read to their end. At the end
// so that no line above it moves (the docs cite this file by line number).
/** Field names that describe a credential, its state or its owner rather than hold it: below a secret name they stay readable. */
const DESCRIPTIVE_FIELD_NAMES = new Set(["type", "in", "name", "location", "scheme", "bearerformat", "description", "title", "format", "user", "username", "kind", "label", "provider", "status", "state", "reason", "createdat", "updatedat", "expiresat", "resolvedat", "headername", "summary"]);

/** What a secret name hides below it: its strings, and, under a name that is a secret itself (`privateKey`), its numbers too. */
const HIDES_STRINGS = 1, HIDES_NUMBERS = 2;

/** The walk behind {@link redactSecretsInJsonValue}; `above` is what the names above hide ({@link HIDES_STRINGS}, {@link HIDES_NUMBERS}). */
function redactJsonTree(value: JsonValue, options: SecretRedactionOptions, key: string | undefined, above: number): JsonValue {
  const mode = options.mode ?? "placeholder";
  const additional = options.additionalSensitiveKeys ?? [];
  const normalized = toJsonRepresentation(value);
  // The decoded auth user is personal data as a whole: its subtree is withheld, containers included.
  if (key !== undefined && isAuthUserFieldName(key)) return REDACTED_PLACEHOLDER;
  // A bare `key` is a credential here, where the label of a pair is known for what it is. Elsewhere it names ordinary data too.
  const named = key !== undefined && (isSensitiveSecretFieldName(key, additional) || normalizeFieldName(key) === "key");
  if (isScalarLeaf(normalized)) {
    if (named && !holdsNoSecret(key!, normalized, additional)) {
      return redactedSecretMarker(normalized, mode);
    }
    const hidden = typeof normalized === "string" ? above & HIDES_STRINGS : typeof normalized === "number" ? above & HIDES_NUMBERS : 0;
    if (hidden !== 0 && !isReadableUnderSecret(key)) return redactedSecretMarker(normalized, mode);
    return typeof normalized === "string" && options.scanValues !== false ? redactSecretValuesInText(normalized, mode) : normalized;
  }
  // A descriptive name keeps only its own value readable; below it the secret name still holds, except under a reference.
  const hides = (named ? hiddenBelow(key!) : 0) | (key !== undefined && isSecretReferenceFieldName(key) ? 0 : above);
  if (Array.isArray(normalized)) {
    const names = secretArgumentNames(normalized, key, additional);
    return normalized.map((item, index) => {
      const pair = secretPairName(item, additional);
      if (pair === undefined || !Array.isArray(item)) return redactJsonTree(item, options, names[index], hides);
      return (toJsonRepresentation(item) as JsonValue[]).map((inner, at) =>
        redactJsonTree(inner, options, pair.slots.includes(at) ? pair.name : undefined, hides));
    });
  }
  const record = normalized as JsonObject;
  const pair = secretPairName(record, additional);
  return Object.fromEntries(Object.entries(record).map(([itemKey, itemValue]) => [
    options.scanValues === false ? itemKey : redactSecretValuesInText(itemKey, mode), // a key is text too (a token-shaped map key)
    redactJsonTree(itemValue as JsonValue, options, pair?.slots.includes(itemKey) === true ? pair.name : isPairNameField(record, itemKey) ? "name" : itemKey, hides)
  ])) as JsonObject;
}

/** Whether `key`, found below a secret name, only describes the credential, its state or its owner. */
export function isReadableUnderSecret(key: string | undefined): boolean {
  // Read as written apart from case, `-`, `_` and spaces, so a name folding would turn into `name` or `type` is not one.
  return key !== undefined && (DESCRIPTIVE_FIELD_NAMES.has(regExpReplace(key, NAME_SEPARATORS, "").toLowerCase()) || isSecretReferenceFieldName(key));
}

let secretNounTest: ((value: string) => boolean) | undefined;
/** What a secret name hides below it: strings always, numbers too when the name is a secret itself, not a setting about one. */
function hiddenBelow(key: string): number {
  secretNounTest ??= regExpTester(/(?:secrets?|passwords?|passphrases?|passwd|apikeys?|credentialvalues?|keys?(?:pem|der|hex|b64|base64|bytes|jwk|value|data|material)?)$/);
  return HIDES_STRINGS | (secretNounTest(normalizeFieldName(key)) ? HIDES_NUMBERS : 0);
}

/** A count of model tokens (`maxTokens`, `input_tokens`): a finite number under it is usage. `backupTokens` and `otpTokens` are codes. */
export function isTokenCountFieldName(key: string): boolean {
  return isCountOfTokens(normalizeFieldName(key));
}

/** A key/value pair held as data, whose name is a secret name: its name and where its value is (fields, or tuple indexes). */
export interface SecretPair {
  readonly name: string;
  readonly slots: readonly (string | number)[];
}

/** Members that name a pair held as data, and members that hold its value, in any case. */
const PAIR_NAME_FIELDS = new Set(["name", "key", "header", "headername", "field", "k"]);
const PAIR_VALUE_FIELDS = new Set(["value", "val", "v", "values", "headervalue"]);

/**
 * The pair `value` holds as data when its name is a secret name ({@link isSensitiveSecretFieldName}), else undefined.
 * A pair is an object with a string `name`, `key`, `header`, `field` or `k` member (any case; any one of them naming a
 * secret counts) and a `value`, `val`, `v` or `values` member (an env list `[{ name: "DB_PASSWORD", value }]`, a HAR
 * header, `{ Key, Value }`), or a two- or three-item array whose first item is a string (a header tuple `["X-Api-Key",
 * value]`). Walkers consult the array form only for an ITEM of a list, so `required: ["password", "email"]` is not read
 * as a pair.
 */
export function secretPairName(value: unknown, additional: readonly string[] = []): SecretPair | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const name: unknown = value.length === 2 || value.length === 3 ? value[0] : undefined;
    return typeof name === "string" && isSensitiveSecretFieldName(name, additional) ? { name, slots: value.length === 2 ? [1] : [1, 2] } : undefined;
  }
  const fields = Object.keys(value);
  const slots = fields.filter((field) => PAIR_VALUE_FIELDS.has(field.toLowerCase()));
  if (slots.length === 0) return undefined;
  for (const field of fields) {
    const name = PAIR_NAME_FIELDS.has(field.toLowerCase()) ? ownField(value, field) : undefined;
    if (typeof name === "string" && isSensitiveSecretFieldName(name, additional)) return { name, slots };
  }
  return undefined;
}

/**
 * Whether `field` names the pair `record` holds as data (a string `name`, `key`, `header`, `field` or `k` beside a
 * `value`, `val`, `v` or `values`): its value is the pair's name, judged as a name and never as a secret by the field's own
 * name, so `{ key: "region", value }` keeps `region` readable.
 */
export function isPairNameField(record: object, field: string): boolean {
  return PAIR_NAME_FIELDS.has(field.toLowerCase()) && typeof ownField(record, field) === "string"
    && Object.keys(record).some((other) => PAIR_VALUE_FIELDS.has(other.toLowerCase()));
}

/** The flag of a program's password argument: `mysql -p <password>`, `sshpass -p <password>`, `docker login -p <password>`, `redis-cli -a <password>`. */
const PASSWORD_FLAGS = new Map([["mysql", "-p"], ["mysqldump", "-p"], ["mariadb", "-p"], ["mysqladmin", "-p"], ["sshpass", "-p"], ["login", "-p"], ["redis-cli", "-a"]]);
/** Flags that name a user on a command line: a `-p` after one takes that user's password. */
const USER_FLAGS = new Set(["-u", "--user", "--username"]);
let portTest: ((value: string) => boolean) | undefined;
/** A port or a port mapping (`8080:80/tcp`), which `-p` takes beside a user in `docker run`. */
function isPort(item: unknown): boolean {
  return typeof item === "string" && (portTest ??= regExpTester(/^[\d.:-]+(?:\/[a-z]+)?$/))(item);
}

/**
 * The secret name each item of a list is found under, by the item before it: the value after a `--password`-style flag
 * whose name is a secret name, after or attached to the password flag of a program the list names (`["mysql", "-p",
 * value]`), after a `-p` that follows a user flag, and every second item of a flat header list
 * (`rawHeaders: ["Authorization", value, ...]`) under a name ending in `header(s)` or `trailer(s)`.
 */
export function secretArgumentNames(list: readonly unknown[], key?: string, additional: readonly string[] = []): ReadonlyArray<string | undefined> {
  const folded = key === undefined ? "" : normalizeFieldName(key);
  const headers = ["header", "headers", "trailer", "trailers"].some((end) => folded.endsWith(end)) && list.every((item) => typeof item === "string");
  const flags = new Set(list.flatMap((item) => {
    const flag = typeof item === "string" ? PASSWORD_FLAGS.get(item.slice(Math.max(item.lastIndexOf("/"), item.lastIndexOf("\\")) + 1)) : undefined;
    return flag === undefined ? [] : [flag];
  }));
  const userFlag = list.findIndex((item) => typeof item === "string" && USER_FLAGS.has(item));
  return list.map((item, index) => {
    const before = index === 0 ? undefined : list[index - 1];
    if (headers) return index % 2 === 1 ? before as string : undefined;
    if (flags.has("-p") && typeof item === "string" && item.length > 2 && item.startsWith("-p")) return "password";
    if (typeof before !== "string") return undefined;
    if (flags.has(before) || (before === "-p" && index > userFlag + 1 && userFlag !== -1 && !isPort(item))) return "password";
    return before.startsWith("-") && isSensitiveSecretFieldName(before, additional) ? before : undefined;
  });
}

// Patterns made once, so each call reuses its guarded copy instead of building one per call.
const NAME_SEPARATORS = /[-_\s]+/g, TRAILING_HEADER = /headers?$/, CAMEL_BOUNDARY = /([a-z0-9])([A-Z])/g, NAME_WORD = /[a-z0-9]+/g, QUOTES = /["']/g;

/** `name` without the dashes of a flag (`--password` is `password`). */
function withoutLeadingDashes(name: string): string {
  let start = 0;
  while (name[start] === "-") start += 1;
  return name.slice(start);
}

let nameWordTest: ((value: string) => boolean) | undefined;
let wordRuleTest: ((value: string) => boolean) | undefined;
let envStyleTest: ((value: string) => boolean) | undefined;
/** Words that make a `*_KEY` name a credential: `X-Auth-Key`, `ocp-apim-subscription-key`, `OMEGA_STORE_KEY`. */
const KEY_OWNER_WORDS = new Set(["auth", "access", "secret", "subscription", "functions", "master", "app", "store", "signing", "encryption", "decryption", "private", "session", "hmac", "license", "webhook"]);
const CREDENTIAL_EXACT_NAMES = new Set(["auth", "bearer", "credential", "jwt", "pass", "pwd", "pw"]);

/**
 * Credential names the substring rule misses: `passwd`, `auth`, `bearer`, `credential`, names that end in
 * `authorization`, `cookie(s)`, `credential` or `keydata`, with or without a trailing `header(s)`
 * (`http.request.header.authorization`, `authorizationHeader`, `sessionCookie`, `client-key-data`), a bare `jwt`, and by the name's last word `pass`, `pwd`, `pw`, `auth` or `jwt` (`DB_PASS`, `mysqlPwd`, `X-Auth`, `idJwt`) or a `key` that a
 * credential word owns (`X-Auth-Key`, `OMEGA_STORE_KEY`), or any upper-case env name ending `_KEY` that is not public.
 * The shell's own `PWD` and `OLDPWD` hold the working directory and stay readable.
 */
function isCredentialNameByWords(key: string, normalized: string): boolean {
  wordRuleTest ??= regExpTester(/pass|pw|key|auth|bearer|credential|cookie|jwt/);
  if (!wordRuleTest(normalized) || key === "PWD" || key === "OLDPWD") return false;
  if (normalized.includes("passwd") || normalized.includes("authkey") || CREDENTIAL_EXACT_NAMES.has(normalized)) return true;
  const unheaded = regExpReplace(normalized, TRAILING_HEADER, "");
  if (["authorization", "cookie", "cookies", "credential", "keydata"].some((end) => unheaded.endsWith(end))) return true;
  nameWordTest ??= regExpTester(/[A-Za-z]/);
  if (!nameWordTest(key)) return false;
  const words = regExpMatchAll(regExpReplace(key, CAMEL_BOUNDARY, "$1 $2").toLowerCase(), NAME_WORD).map((match) => match[0]);
  const last = words[words.length - 1];
  if (last === "pass" || last === "pwd" || last === "pw" || last === "auth" || last === "jwt") return true;
  if ((last !== "key" && last !== "keys") || words.length < 2 || words.includes("public")) return false;
  envStyleTest ??= regExpTester(/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/);
  return words.slice(0, -1).some((word) => KEY_OWNER_WORDS.has(word)) || envStyleTest(key);
}

let plainNameTest: ((value: string) => boolean) | undefined;
let referenceEndTest: ((value: string) => boolean) | undefined;
/** A name written with letters, digits, `.`, `_`, `-` and spaces only: the spellings a reference name (`secretRef`, `secret.ref`) takes. */
function isPlainNameSpelling(key: string): boolean {
  return (plainNameTest ??= regExpTester(/^[A-Za-z0-9._\s-]+$/))(key);
}
/** A name that ends, as written, in `ref` or `refs`. */
function isReferenceEnding(key: string): boolean {
  return (referenceEndTest ??= regExpTester(/refs?$/i))(key);
}

/** What {@link isCredentialNameByWords} said about names seen before, as {@link plainNames} keeps their plain form. */
const credentialNames = new Map<string, boolean>();
function isCredentialName(key: string, normalized: string): boolean {
  const known = credentialNames.get(key);
  if (known !== undefined) return known;
  const isOne = isCredentialNameByWords(key, normalized);
  if (key.length <= LONGEST_NAME_KEPT) {
    if (credentialNames.size >= PLAIN_NAMES_KEPT) credentialNames.clear();
    credentialNames.set(key, isOne);
  }
  return isOne;
}

/**
 * Whether a name says outright that it holds a secret, read with only its `-`, `_` and spaces dropped. A name that is ordinary in the
 * output of a tool (the `key` of an issue, the `pass` of a test run, the `pwd` of a shell, a path used as a key) says nothing.
 */
function saysSecretAsWritten(key: string, additional: readonly string[]): boolean {
  const name = regExpReplace(key, NAME_SEPARATORS, "").toLowerCase();
  if (additional.some((one) => regExpReplace(one, NAME_SEPARATORS, "").toLowerCase() === name)) return true;
  if (name.endsWith("ref") || name.endsWith("refs") || name === "secretresolution" || name === "secretresolutionevidence") return false;
  return ["secret", "password", "passphrase", "token", "apikey", "credentialvalue"].some((word) => name.includes(word))
    || ["credentials", "authorization", "proxyauthorization", "cookie", "setcookie", "cookies"].includes(name) || isKeyMaterialName(name);
}

let commandLineNameTest: ((value: string) => boolean) | undefined;
/** A run of name characters that names a credential on a command line: `--password`, `aws_secret_access_key`, `DB_PASS`. */
function isCommandLineSecretName(name: string): boolean {
  commandLineNameTest ??= regExpTester(/secret|passw(?:or)?d|passwd|pwd|(?<![a-z])pass(?![a-z])|_pw(?![a-z])|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|(?:signing|encryption|master|hmac|app|session|license|store)[_-]?key|credential|tokens?(?![a-z])|_tokens?/i);
  return commandLineNameTest(name);
}

let yamlNameTest: ((value: string) => boolean) | undefined;
let yamlReadableTest: ((value: string) => boolean) | undefined;
let quotedTest: ((value: string) => boolean) | undefined;
let phraseNameTest: ((value: string) => boolean) | undefined;
/** The longest list key read: a longer `name:` is prose, not YAML. */
const LIST_KEY_MAX_CHARS = 128;

/** A secret name in YAML whose value is on the lines below it: its column, what replaces a value, and whether several plain words are one. */
interface YamlSecret { readonly indent: number; readonly marker: string; readonly phrases: boolean }

/** What may stand before a member's name: the indent, the error name a stack trace starts with, a list dash. */
const YAML_LEAD = /^\s*([A-Za-z]{0,64}Error: )?(?:- \s*)?/;

/** `line` as a YAML member (`name:` or `- name:`): the name without its quotes, its column and where its value starts. */
function yamlMember(line: string): { readonly name: string; readonly quoted: boolean; readonly column: number; readonly value: number } | undefined {
  const [lead, errorName] = regExpExec(YAML_LEAD, line)!;
  const keyed = line.slice(lead.length);
  const colon = keyed.indexOf(":");
  if (colon <= 0 || colon > LIST_KEY_MAX_CHARS || (colon + 1 < keyed.length && !isWhitespace(keyed[colon + 1]!))) return undefined;
  const written = keyed.slice(0, colon);
  if (!(yamlNameTest ??= regExpTester(/^(["']?)[A-Za-z0-9_.-]+\1$/))(written)) return undefined;
  const quoted = written[0] === "\"" || written[0] === "'";
  const column = errorName === undefined ? lead.length : line.length - line.trimStart().length;
  return { name: quoted ? written.slice(1, -1) : written, quoted, column, value: lead.length + colon + 1 };
}

/** Where the value at or after `from` starts and ends in `line`, without a comment after it. */
function yamlValueSpan(line: string, from: number, json: boolean): readonly [start: number, end: number] {
  const start = line.length - line.slice(from).trimStart().length;
  if (json) return jsonValueSpan(line, start);
  const closing = line[start] === "[" ? "]" : line[start] === "\"" || line[start] === "'" ? line[start]! : undefined;
  const closed = closing === undefined ? -1 : line.lastIndexOf(closing);
  if (closed > start) return [start, closed + 1];
  const comment = line[start] === "#" ? start : line.indexOf(" #", start);
  return [start, start + line.slice(start, comment === -1 ? line.length : comment).trimEnd().length];
}

/** Whether a value starts with a marker already, so redacting a text twice changes nothing and a marker opens no list. */
function yamlMasked(value: string): boolean {
  return value.startsWith(REDACTED_PLACEHOLDER) || value.startsWith("[REDACTED");
}

/** Where the `]` that ends a list stands in `value`, -1 when the list goes on (the `]` of a marker ends none). */
function yamlListEnd(value: string): number {
  const written = value.endsWith(",") ? value.slice(0, -1) : value;
  return written.endsWith("]") && (!written.endsWith(REDACTED_PLACEHOLDER) || written.endsWith("]]")) ? written.length - 1 : -1;
}

/** One YAML value below a secret name, masked: a scalar, or with `list` the items of a `[a, b]` list (`opens`) or of a line inside one. */
function maskYamlValue(value: string, secret: YamlSecret, list: boolean, opens: boolean): string {
  yamlReadableTest ??= regExpTester(/^(?:-?[\d.]+|true|false|null|~|[|>][+-]?|[&*]\S+|\{.*|\[(?:redacted|REDACTED)[^\]]*\])?$/);
  if (list) {
    const open = opens ? 1 : 0;
    const end = yamlListEnd(value);
    const close = end === -1 ? value.length : end;
    const items = splitLiteral(value.slice(open, close), ",").map((item) =>
      yamlReadableTest!(item.trim()) ? item : item.slice(0, item.length - item.trimStart().length) + secret.marker);
    return value.slice(0, open) + items.join(",") + value.slice(close);
  }
  if (yamlReadableTest(value)) return value;
  return !isWhitespace(value) || secret.phrases || isQuoted(value) ? secret.marker : value;
}

function isQuoted(value: string): boolean {
  return (quotedTest ??= regExpTester(/^(["']).*\1$/))(value);
}

/**
 * `text` with what a secret name holds in YAML masked: the items of its list (`apiKeys:` then `- item` lines, or
 * `apiKeys: [a, b]` on one line or several) and the values nested below it. A value is one word or a quoted string, or
 * several words under a password or passphrase name that is not a heading (quoted, on its own line too), so a prose list
 * under a heading keeps its words; numbers, booleans and descriptive members (`type: apiKey`) stay readable. One pass over the lines.
 */
export function redactSecretListsInText(text: string): string {
  if (!text.includes(":")) return text;
  const lines = splitLiteral(text, "\n");
  let secret: YamlSecret | undefined;
  let openList = false; // inside a `[` that an earlier line left open
  let depth = 0; // how many brackets of a list in JSON are open
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const body = line.trim();
    if (body.length === 0) continue;
    const item = body.startsWith("- ");
    const indent = line.length - line.trimStart().length;
    const member = openList ? undefined : yamlMember(line);
    if (body[0] === "{") openList = false;
    const below = secret !== undefined && (openList || indent > secret.indent || (item && indent === secret.indent));
    if (!below) {
      secret = member === undefined || !isSensitiveSecretFieldName(member.name) ? undefined : {
        indent: member.column, marker: member.quoted ? `"${REDACTED_PLACEHOLDER}"` : REDACTED_PLACEHOLDER,
        phrases: (phraseNameTest ??= regExpTester(/^(?![A-Z][a-z]*$).*(?:[Pp]ass(?:word|[Pp]hrase|wd)|PASS(?:WORD|PHRASE|WD))/))(member.name)
      };
    }
    if (secret === undefined || (member === undefined && !item && !openList) || (below && member !== undefined && isReadableUnderSecret(member.name))) continue;
    const [start, end] = yamlValueSpan(line, member?.value ?? (item ? indent + 2 : 0), member?.quoted ?? (openList && isJsonSecret(secret)));
    const value = line.slice(start, end);
    const list: boolean = openList || (!yamlMasked(value) && value.startsWith("[") && (value === "[" || value.endsWith("]") || value.endsWith(",")));
    if (list && isJsonSecret(secret)) {
      const masked = maskJsonList(value);
      lines[index] = line.slice(0, start) + masked.text + line.slice(end);
      depth = (openList ? depth : 0) + masked.opened;
      openList = depth > 0;
      if (!below && !openList) secret = undefined;
      continue;
    }
    if (list || below || (secret.phrases && isQuoted(value))) lines[index] = line.slice(0, start) + maskYamlValue(value, secret, list, !openList) + line.slice(end);
    openList = list && yamlListEnd(value) === -1;
    if (!below && !openList && value.length > 0) secret = undefined; // the name's own line holds its whole value
  }
  return lines.join("\n");
}

/**
 * The source of a pattern for a secret that is one shell word: a quoted string whose closing quote ends the word, or every
 * character to the next white space, quotes included, but for one quote at the end (it closes what the word stands in).
 */
function secretWord(): string {
  return String.raw`(?:(?<quote>\\{0,31}["'])(?:(?!\k<quote>)[^\r\n])+\k<quote>(?=\s|$|\\{1,31}[nrt])|(?!(?:\\{0,31}["'])+(?:\s|$|\\{1,31}[nrt])|(?:\\{0,31}["']){2}(?:[}\]]+(?:[\s"'\\,]|$)|,\s{0,8}\\{0,31}"))\S+?(?=(?:\\{0,31}"|')?(?:\s|$)))`;
}

/** One stretch of a text that a rule masks, and what replaces it. */
interface SecretSpan { readonly start: number; readonly end: number; readonly marker: string }

/** The marker of a value found by the name next to it alone. */
const ASSIGNED_VALUE_MARKER = "[REDACTED:secret.assigned-value]";
/** How a rule that stops at quotes ends ({@link endThroughQuotes} reads on from there). */
const ASSIGNED_VALUE_TAIL = String.raw`|\\[^\s"'])+`;
/** Quotes before a value of 8 or more characters with a letter and a digit, which may start with a few marks (`="]<value>`). */
const QUOTED_VALUE = String.raw`(?:\\{0,7}["'])+)(?=[^\sA-Za-z0-9"'&\\]{0,8}(?=[0-9_-]{0,64}[A-Za-z])(?=[A-Za-z_-]{0,64}\d)[A-Za-z0-9+/_.~-]{8})(?:[^`;
/** What a value in quotes does not hold: the marks that end a bare one (`&` before the next query parameter) are part of it. */
const QUOTED_CLASS = String.raw`\s"'\\`;
/** A base64 run that starts with the encoding of `-----BEGIN` (a kubeconfig `client-key-data`, a wrapped PEM). */
const BASE64_PEM = /\bLS0tLS1CRUdJTi[A-Za-z0-9+/]{16,}={0,2}/g;

/** Where the base64-wrapped private keys of `text` stand; a wrapped certificate (public) stays readable. */
function base64PrivateKeySpans(text: string): SecretSpan[] {
  if (!text.includes("LS0tLS1CRUdJTi")) return [];
  return regExpMatchAll(text, BASE64_PEM)
    .filter(([run]) => Buffer.from(run, "base64").toString("latin1").includes("PRIVATE KEY"))
    .map(({ 0: run, index }) => ({ start: index, end: index + run.length, marker: REDACTED_PLACEHOLDER }));
}

/**
 * The rules that read a value to its end: header lines (`Cookie:`, `Set-Cookie:`, `Authorization:` with any scheme or none), values
 * behind a name, signed URLs (`sig=`, `X-Amz-Signature=`, `X-Goog-Signature=`), webhook and bot URLs whose path is the credential, and
 * the credential flags of `curl -u`, `mysql -p`, `sshpass -p` and `redis-cli -a`. A cookie line is read to its end, or to the quote
 * that opened it.
 */
function wholeValueRules(): ReadonlyArray<readonly [RegExp, string]> {
  const masked = `$1${REDACTED_PLACEHOLDER}`, word = secretWord(), noUser = noUserAndPassword();
  return [
    [new RegExp(String.raw`(Authorization:\s*(?:Bearer|Basic)\s+)${word}`, "gi"), masked],
    [/((?:api[_-]?key|secret|token|password|passwd|access[_-]?key|(?<![a-z])pass|_pwd?|(?:signing|encryption|master|hmac|app|license|store)[_-]?key)=)(?:[^&\s"'\\]|\\[^\s"'])+/gi, masked],
    [/([?&]key=)(?:[^&\s"'#\\]|\\[^\s"'])+/gi, masked],
    [/(passphrase=)(?:[^&\s"'\\;,]|\\[^\s"'])+/gi, masked],
    [/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY BLOCK-----(?:(?!-----BEGIN )[\s\S])*?-----END (?:[A-Z ]+ )?PRIVATE KEY BLOCK-----/g, PRIVATE_KEY_MARKER], // PGP; the others are read above
    [new RegExp(String.raw`((?:^|['"])[ \t]*(?:[<>][ \t]*)?(?:proxy-)?authorization:[ \t]*(?:[A-Za-z]{2,20}[ \t]+)?)(?!\{(?:\s|\\+[nrt]|$))${word}`, "gim"), masked],
    [/(^[ \t]*(?:[<>][ \t]*)?(?:set-)?cookie:[ \t]*)[^\r\n]+/gim, masked],
    [/((\\{0,7}['"])[ \t]*(?:[<>][ \t]*)?(?:set-)?cookie:[ \t]*)(?:(?!(?<!\\)\2)[^\r\n])+/gi, masked],
    [/([?&](?:sig|signature|x-amz-signature|x-goog-signature)=)(?:[^&\s"'#\\]|\\[^\s"'])+/gi, masked],
    [/(hooks\.slack\.com\/services\/[^/\s]+\/[^/\s]+\/)(?:[^\s"'?#/\\]|\\[^\s"'])+/gi, masked],
    [/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[\w-]+/gi, masked],
    [/(api\.telegram\.org\/(?:file\/)?bot)\d+:[\w-]+/gi, masked],
    [new RegExp(String.raw`((?<!\S)(?:-u|--user)(?:[ \t]+|=)['"]?${noUser}[^\s:'"]+:)${word}`, "g"), masked],
    [new RegExp(String.raw`(\b(?:mysql|mysqldump|mariadb|mysqladmin)\b[^\n]{0,256}?[ \t]-p)${word}`, "g"), masked],
    [new RegExp(String.raw`(\bsshpass[ \t]+-p[ \t]*)${word}`, "g"), masked],
    [new RegExp(String.raw`(\bredis-cli\b[^\n]{0,256}?[ \t]-a[ \t]+)${word}`, "g"), masked]
  ];
}

/** {@link wholeValueRules}, and each rule that stops at quotes once more for a value that starts with one. */
const WHOLE_VALUE_RULES: ReadonlyArray<readonly [RegExp, string]> = wholeValueRules().flatMap((rule) => !rule[0].source.endsWith(ASSIGNED_VALUE_TAIL) ? [rule]
  : [rule, [new RegExp(splitLiteral(rule[0].source, ")(?:[^").map((part, index) => index === 0 ? part : `${QUOTED_CLASS}${part.slice(part.indexOf("]"))}`).join(QUOTED_VALUE), "gi"), rule[1]] as const]);

/**
 * `text` through the rules here and then through `rules`, the ones above. Each rule here reads the text as it is, and whatever any of them
 * finds is masked, so a rule that reads its value too far, over the name of the next one, can only mask more. It never shows a word that
 * the rules above hide: where it would, those are first. A value that only stands for a secret stays, as it does above.
 */
function withValuesToTheirEnd(text: string, rules: (text: string) => string, options: SecretTextRedactionOptions): string {
  const find = ownField(options, "find");
  const first = maskWholeValues(text, find);
  if (first === text) return rules(text);
  const plain = rules(text), masked = rules(first), lines = withRealLineBreaks(text);
  // The rules above read on through a line break that is written `\n`, over the names in the next line. What they hide only so is no secret.
  const isWhole = lines !== text && !showsMoreThan(lines, rules(lines))(withRealLineBreaks(masked));
  const whole = isWhole ? masked : neverLess(text, plain, masked, (line) => redactSecretsInText(line, options));
  // A private key that a rule here has read a part of is masked by its body, as above.
  return sweepPrivateKeyBodies(whole === plain && whole !== masked ? maskWholeValues(plain, find) : whole, privateKeyBodyWindows(text));
}

function maskWholeValues(text: string, find: SecretFinder | undefined): string {
  return redactSecretListsInText(maskSpans(text, secretSpans(text, find)));
}

const EDGE_QUOTES = /^(?:\\*["'])+|(?<![\\"'])(?:\\*["'])+$/g;
/** Whether a value that a rule found stands for a secret and is not one, with the quotes around it or without them. */
function isNoSecret(value: string): boolean {
  const bare = regExpReplace(value, EDGE_QUOTES, "");
  if (isStandIn(value) || isStandIn(bare)) return true;
  const quote = regExpExec(ANY_QUOTE, bare)?.index ?? 0;
  // "`token=...`-style", and a look-up in code, `os.environ['X']`
  return quote > 0 && (bare[quote] === "`" || "[(".includes(bare[quote - 1]!)) && isStandIn(bare.slice(0, quote));
}
const ANY_QUOTE = /["'`]/;
/** A mark that stands in front of a value already. */
const MARK_IN_FRONT = /^(?:\\*["'])*\[redacted(?:-key|-jwt| private key|:sha256:[0-9a-f]+|:secret\.[a-z-]+)?\]/i;

/** `spans` without what stands for a secret and is not one, and without the marks that stand there already. */
function withoutStandIns(text: string, spans: readonly SecretSpan[]): SecretSpan[] {
  const judged = new Map<string, boolean>(); // a long text has the same few values many times
  const isLeft = (value: string, marker: string): boolean => {
    const key = `${marker}\n${value}`;
    let left = judged.get(key);
    // A key that is known by its form is left to the rules above, which know where it ends.
    if (left === undefined) judged.set(key, (left = isNoSecret(value) || (marker === ASSIGNED_VALUE_MARKER && redactSecretValuesInText(value) !== value)));
    return left;
  };
  return spans.flatMap(({ start: from, end, marker }) => {
    let start = from;
    if ("[\\\"'".includes(text[from] ?? " ")) start += regExpExec(MARK_IN_FRONT, text.slice(from, end))?.[0].length ?? 0;
    while (start < end && isWhitespace(text[start]!)) start += 1;
    if (start === end) return [];
    let value = text.slice(start, end);
    const command = value.indexOf("$(");
    if (command > 0 && text[start - 1] !== "'" && text[start] !== "'") value = value.slice(0, command); // a command in it is no part of the secret
    return isLeft(value, marker) ? [] : [{ start, end: start + value.length, marker }];
  });
}

/** Words of a name that the detector of named values does not know (`SMTP_PASS`, `_auth`, `ENCRYPTION_KEY`, `client-key-data`, `API key`), and those that it does. */
const OTHER_NAME = String.raw`_pass(?![a-z])|_pw(?![a-z])|_auth(?![a-z])|(?:signing|encryption|master|hmac|app|session|license|store)[_-]?key|key[_-]data|(?:api|access|private|secret)[ \t]key`;
const KNOWN_NAME = String.raw`secret|passw(?:or)?d|passwd|pwd|(?:api|access|private|auth)[_-]?key|credential|tokens?(?![a-z])`;
/** A name, also in front of quotes that are escaped more than once, and its value (looked ahead, not consumed: a value may hold the next name). */
const NAME_AND_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,128}(?:${OTHER_NAME}|${KNOWN_NAME})[A-Za-z0-9_.-]{0,128})(?:\\{0,7}["'])?\s*[:=]\s*(?:\\{0,7}["'])?(?=([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2}))`,
  "gi"
);
const PASSWORD_WORD = /_pass(?![a-z])|_pw(?![a-z])/gi, OTHER_WORD = new RegExp(OTHER_NAME, "gi");
/** The values behind these names, each judged by that detector as a value of a name that it knows. */
function otherAssignedFindings(text: string): GuardFinding[] {
  return regExpMatchAll(text, NAME_AND_VALUE).flatMap(({ 0: lead, 1: name, 2: value, index }) => {
    const start = index + lead.length, end = start + value!.length;
    const known = regExpReplace(regExpReplace(name!, PASSWORD_WORD, "_password"), OTHER_WORD, "secret");
    if (text[end] === "(" || assignedValueFindings(`${known}=${value}`).length === 0) return [];
    return [{ detector: "secret.assigned-value", class: "secret" as const, span: { start, end }, redactedPreview: `…(${value!.length} chars)` }];
  });
}

export interface SecretTextRedactionOptions {
  /** The rules of the surface itself ({@link SecretFinder}): what they find is masked too. */
  readonly find?: SecretFinder;
}

/**
 * Everything the free-text rules find in `text`, each reading the text as it is. A text that writes its line breaks and tabs
 * `\n` (a string in JSON) is read twice: as it is, where a value goes on through them, and with real ones, where each line
 * is read as it would be on its own.
 */
function secretSpans(text: string, find?: SecretFinder): SecretSpan[] {
  const lines = withRealLineBreaks(text);
  const reads = lines === text ? [text] : [text, lines];
  const found = reads.map((read) => WHOLE_VALUE_RULES.flatMap((rule) => ruleSpans(read, rule)));
  // A value that a rule ends at a `&`, where the next parameter or command begins, ends there. In quotes, it ends at the quote.
  const starts = new Set(found.flat().map(({ start }) => start));
  const parameters = new Set(found.flat().filter(({ end }) => text[end] === "&").map(({ start }) => start));
  const assigned: SecretSpan[] = [];
  // The names are read in the text as it is, where no rule has taken one, and without the values the rules found, which end
  // the value before them (`--password <value>&token=<value>`).
  const blanked = maskSpans(text, found[found.length - 1]!, ({ start, end }) => "[".repeat(end - start));
  for (const findings of [text, ...(blanked === text ? [] : [blanked])].flatMap((names) => [assignedValueFindings(names), commandLineFindings(names), otherAssignedFindings(names)])) {
    let covered = 0;
    for (const { span } of findings) {
      if (span === undefined || span.end <= covered) continue;
      const quoted = span.start > 0 && "\"'".includes(text[span.start - 1]!);
      if (parameters.has(span.start) && !quoted) continue;
      const next = quoted || starts.has(span.end) ? undefined : nextSecretParameter(text, span);
      covered = quoted ? span.end : next?.end ?? endThroughQuotes(text, endThroughBackslashes(text, span.end));
      if (next === undefined) assigned.push({ start: span.start, end: covered, marker: ASSIGNED_VALUE_MARKER });
      else assigned.push({ start: span.start, end: next.name, marker: ASSIGNED_VALUE_MARKER }, { start: next.value, end: next.end, marker: ASSIGNED_VALUE_MARKER });
    }
  }
  // What the rules and the names found in the text as it is goes on through written line breaks, each on its own.
  const own = find === undefined ? [] : reads.map((read) => ownSpans(find, read));
  const spans = [found[0]!, assigned, ...own.slice(0, 1)].flatMap((group) => lines === text ? group : mergeSpans(group).flatMap((span) => withoutNextNames(lines, span)));
  if (lines !== text) spans.push(...found[1]!, ...own.slice(1).flat());
  return withoutStandIns(text, withValuesAfterNames(text, lines, mergeSpans([...spans, ...reads.flatMap(base64PrivateKeySpans)])));
}

const WRITTEN_BREAK = /(?<!\\)\\+[nrt]/g;
/** `text` with each `\n`, `\r` and `\t` it writes made a real one, repeated so that every index stays. */
function withRealLineBreaks(text: string): string {
  if (!text.includes("\\")) return text;
  return regExpReplace(text, WRITTEN_BREAK, (written: string) => (written.endsWith("t") ? "\t" : "\n").repeat(written.length));
}

/** The spans in their order. Spans that meet are one, under the marker that says most. */
function mergeSpans(spans: readonly SecretSpan[]): SecretSpan[] {
  const merged: { start: number; end: number; marker: string }[] = [];
  for (const { start, end, marker } of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged[merged.length - 1];
    if (end <= start) continue;
    if (last === undefined || start > last.end) {
      merged.push({ start, end, marker });
      continue;
    }
    last.end = Math.max(last.end, end);
    if (last.marker === ASSIGNED_VALUE_MARKER || marker === PRIVATE_KEY_MARKER) last.marker = marker;
  }
  return merged;
}

/** `text` with every span masked ({@link mergeSpans}). */
function maskSpans(text: string, spans: readonly SecretSpan[], mask: (span: SecretSpan) => string = ({ marker }) => marker): string {
  let out = "";
  let kept = 0;
  for (const span of mergeSpans(spans)) {
    out += text.slice(kept, span.start) + mask(span);
    kept = span.end;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

/**
 * What one free-text rule masks in `text`. A rule reads a value through its quotes, but never through a quote that closes a
 * JSON string: the parts between those are read one by one, so JSON in the text still parses. A private key is the
 * exception: its lines may be separate JSON strings.
 */
function ruleSpans(text: string, [rule, replacement]: readonly [RegExp, string]): SecretSpan[] {
  const marker = replacement === PRIVATE_KEY_MARKER ? PRIVATE_KEY_MARKER : REDACTED_PLACEHOLDER;
  const quotesEnd = rule.source.endsWith(ASSIGNED_VALUE_TAIL), ofAnOption = regExpTest(OF_AN_OPTION, rule.source);
  const find = (part: string): ReadonlyArray<readonly [number, number]> => ruleMatches(part, rule, replacement, quotesEnd);
  const found = find(text);
  if (found.length === 0 || marker === PRIVATE_KEY_MARKER) return found.map(([start, end]) => ({ start, end, marker }));
  const spans: SecretSpan[] = [];
  const ends = jsonStringEnds(text, valueReader(found));
  for (let from = 0, next = 0; from < text.length; next += 1) {
    const to = ends[next] ?? text.length;
    const part = text.slice(from, to);
    const opened = quotesEnd ? quoteOpenings(part) : undefined;
    let covered = 0;
    for (const [start, end] of find(part)) {
      if (end <= covered) continue;
      // In a string of a document, a value may also hold an escaped quote that nothing before the value opened.
      covered = opened === undefined ? end
        : endThroughQuotes(part, end, (escapes) => next < ends.length && escapes > 0 && opened(escapes) >= start);
      const [first, last] = ofAnOption ? withoutItsQuotes(part, start, covered) : [start, covered];
      spans.push({ start: from + first, end: from + last, marker });
    }
    from = to;
  }
  return spans;
}

/**
 * Where the values that `rule` finds in `text` stand. A value read to the next white space may hold the start of the next
 * match (`-p<value>;mysql -p<value>`), so the search goes on inside the value, near enough to its end
 * ({@link LONGEST_LEAD}) for a match whose own value stands after it; any other is masked with the value it is in. So a long
 * value is read a bounded number of times. The rules with a name right before the value (`token=`) go on after it: it holds
 * no other name whose value it does not hold too.
 */
function ruleMatches(text: string, rule: RegExp, replacement: string, goesOnAfter: boolean): Array<readonly [start: number, end: number]> {
  const matches: Array<readonly [number, number]> = [];
  rule.lastIndex = 0;
  for (let match = regExpExec(rule, text); match !== null; match = regExpExec(rule, text)) {
    const end = match.index + match[0].length;
    const start = replacement.startsWith("$1") ? match.index + match[1]!.length : match.index;
    matches.push([start, end]);
    rule.lastIndex = goesOnAfter || start === match.index ? end : Math.max(start, end - LONGEST_LEAD);
  }
  rule.lastIndex = 0;
  return matches;
}

/** The rules for the option of a command: a quote around its value belongs to the shell, and stays. */
const OF_AN_OPTION = /sshpass|mysql|redis-cli|--user/;
const IN_ITS_QUOTES = /^(\\*["'])[^]*\1$/;
function withoutItsQuotes(text: string, start: number, end: number): readonly [start: number, end: number] {
  const value = text.slice(start, end);
  const quote = regExpExec(IN_ITS_QUOTES, value)?.[1]?.length ?? 0;
  if (end - start > 2 * quote && quote > 0) return [start + quote, end - quote];
  // Without quotes the value ends where the command does: what follows has to be seen.
  const next = "\"'".includes(text[start - 1] ?? " ") || regExpTest(EITHER_QUOTE, value) ? undefined : regExpExec(COMMAND_ENDS, value)?.index;
  return [start, next === undefined || next === 0 ? end : start + next];
}
const COMMAND_ENDS = /[;|&<>`]/, EITHER_QUOTE = /["']/;

/** Longer than what a rule reads before a value that starts after white space (`mysql`, up to 256 characters, then ` -p`). */
const LONGEST_LEAD = 300;

/** What follows a quote that does not end the value it is in: more of the value, not what stands after a string. */
const VALUE_GOES_ON = /(?:\\{0,7}["']){0,3}[^\s,:;)}\]<>|/&?"'\\]/y;
/** What follows a quote that ends a string in JSON or code, whatever opened it. */
const STRING_ENDED = /[,:;)}\]]*(?:\s|$|\\{0,7}["']|[{[])/y;
const VALUE_RUN = /(?:[^&\s"'\\]|\\[^\s"'])*/y;

/**
 * Where a value that a rule read up to `end` ends when the quotes inside it are read too (`password=ab"cd`). A quote is
 * inside when more of the value follows it, or when `unopened` says so for the backslashes before it and no string ends
 * there. The backslashes before the quote that ends the value stay with it, so it means what it did.
 */
function endThroughQuotes(text: string, end: number, unopened?: (escapes: number) => boolean): number {
  for (let at = end; ; ) {
    let quote = at;
    while (text[quote] === "\\") quote += 1;
    if (text[quote] !== "\"" && text[quote] !== "'") return at;
    const escapes = slashesBefore(text, quote, 0);
    const follows = (pattern: RegExp): boolean => { pattern.lastIndex = quote + 1; return regExpExec(pattern, text) !== null; };
    if (!follows(VALUE_GOES_ON) && (unopened?.(escapes) !== true || follows(STRING_ENDED))) return quote - escapes;
    VALUE_RUN.lastIndex = quote + 1;
    at = quote + 1 + regExpExec(VALUE_RUN, text)![0].length;
  }
}

/** Where the first double quote with a number of backslashes before it stands in `text`, `Infinity` when there is none. */
function quoteOpenings(text: string): (escapes: number) => number {
  let first: Map<number, number> | undefined;
  return (escapes) => {
    if (first === undefined) {
      first = new Map();
      for (let quote = text.indexOf("\""), from = 0; quote !== -1; from = quote + 1, quote = text.indexOf("\"", from)) {
        const slashes = slashesBefore(text, quote, from);
        if (!first.has(slashes)) first.set(slashes, quote);
      }
    }
    return first.get(escapes) ?? Infinity;
  };
}

const JSON_LITERAL = String.raw`(?:-?\d[\d.eE+-]*|true|false|null|NaN|-?Infinity)`;
const JSON_LITERALS = new RegExp(String.raw`(?<![\w.+-])${JSON_LITERAL}(?![\w.])`, "g");
/** What {@link jsonMarks} leaves of the text between two strings of one document: a literal reads `0`, white space a space. */
const JSON_MARKS = "{}[],: 0";
/** What stands before the first bracket of a document. A bracket after anything else may be part of a word (`u:["`). */
const BEFORE_JSON = " (\"'`=\\";

/** Whether the character at `at` is in a value that a rule masks and that starts at `from` or later. Asked for `at` in ascending order. */
type InMaskedValue = (from: number, at: number) => boolean;

/** The credentials of a URL, up to the end of the text. */
const OPEN_USERINFO = /:\/\/[^/@\s]*$/;
const OPEN_USERINFO_MAX_CHARS = 256;
/** {@link InMaskedValue} for the credentials of a URL. */
const userinfoReader = (text: string): InMaskedValue => (from, at) =>
  regExpTest(OPEN_USERINFO, text.slice(Math.max(from, at - OPEN_USERINFO_MAX_CHARS), at));

/** {@link InMaskedValue} for the values a rule finds, in their order. */
function valueReader(values: ReadonlyArray<readonly [start: number, end: number]>): InMaskedValue {
  let next = 0;
  return (from, at) => {
    while (next < values.length && values[next]![1] <= at) next += 1;
    return next < values.length && from <= values[next]![0] && values[next]![0] <= at;
  };
}

/** White space in a JSON document, and what follows each kind of its strings: a member's name, a member's value (then the next name, whose quote is captured) and an item of a list. */
interface JsonGrammar { readonly spaces: RegExp; readonly name: RegExp; readonly value: RegExp; readonly item: RegExp }
function jsonGrammar(space: string): JsonGrammar {
  // How a value starts, and what ends an object or list after its last string: the end of the word, the call or quote it stands in, or the next value.
  const start = String.raw`(?:\\*"|[{[]|${JSON_LITERAL}(?=[\s,}\]\\]|$)|${space}|$)`;
  const close = String.raw`[}\]]+(?:(?=${space}|$|['${"`"})](?:[\s,;.)}\]]|$)|[{[](?:\\*"|[{[\]}]))|(?=\\*")(?<=\\"[}\]]+)|,(?=${start}))`;
  return {
    spaces: new RegExp(`${space}+`, "g"),
    name: new RegExp(`${space}*(?::(?=${start})|$)`, "y"),
    value: new RegExp(String.raw`,?(?=${space}|$)|,(\\*")|(?=\})${close}`, "y"),
    item: new RegExp(String.raw`(?=${space}|$)|,(?=${start})|(?=\])${close}`, "y")
  };
}
const JSON_GRAMMAR = jsonGrammar(String.raw`\s`);
/** The same for a document held in a string, which may write its line breaks and tabs `\n`. */
const HELD_JSON_GRAMMAR = jsonGrammar(String.raw`(?:\s|(?<!\\)\\+[nrt])`);

/**
 * The strings of the JSON held in one string (or in the text itself): the brackets open where the last one closed (none:
 * no document is being read), and, inside a string, how far its quotes are escaped (-1: outside) and what follows it.
 */
interface JsonLevel { brackets: string[]; escapes: number; after: RegExp }
const jsonLevel = (): JsonLevel => ({ brackets: [], escapes: -1, after: JSON_GRAMMAR.name });

/**
 * Where the JSON strings in `written` end: the index of each closing quote, or of the backslashes that escape it. JSON held
 * in a JSON string is read too, by how far its quotes are escaped. A quote that is not where JSON has one closes nothing.
 * A text that is one JSON string itself ends at its last quote.
 */
function jsonStringEnds(written: string, inValue: InMaskedValue): number[] {
  const { text, padding } = withPlainQuotes(written);
  const ends: number[] = [];
  const levels = [jsonLevel()]; // one for each string held in another; only the last is outside a string
  let from = 0; // after the last quote
  for (let quote = text.indexOf("\""); quote !== -1; quote = text.indexOf("\"", from)) {
    const slashes = slashesBefore(text, quote, from);
    const depth = levels.findIndex(({ escapes }) => escapes === -1 || closesAt(escapes, slashes));
    const level = levels[depth]!;
    if (level.escapes === -1) {
      if (openJsonString(level, text, from, quote - slashes, (at) => inValue(ends[ends.length - 1] ?? 0, at))) levels.push(jsonLevel());
      else if (level.brackets.length === 0 && endsCutString(text, quote, slashes)) {
        ends.push(quote - slashes - (padding.get(quote) ?? 0));
        level.brackets = ["{"];
      }
    } else if (closesJsonString(level, text, quote)) {
      ends.push(quote - slashes % (2 * (level.escapes + 1)) - (padding.get(quote) ?? 0));
      level.escapes = -1;
      levels.length = depth + 1;
    }
    from = quote + 1;
  }
  const opening = text.length - text.trimStart().length;
  const closing = text.trimEnd().length - 1;
  if (text[opening] === "\"" && closing > opening && closingQuote(text, opening + 1, 0) === closing) ends.push(closing);
  return ends;
}

/** `written` with every quote that JSON spells `\u0022` written `\"`, after spaces so that each index stays; `padding` counts them. */
function withPlainQuotes(written: string): { text: string; padding: ReadonlyMap<number, number> } {
  const padding = new Map<number, number>();
  const text = !written.includes("u0022") ? written : regExpReplace(written, /(?<!\\)(\\{1,7})u0022/g, (spelled: string, { length }: string, at: number) => {
    const quote = `${"\\".repeat(length % 2 === 1 ? length : 2 * length - 1)}"`;
    if (quote.length > spelled.length) return spelled;
    padding.set(at + spelled.length - 1, spelled.length - quote.length);
    return quote.padStart(spelled.length);
  });
  return { text, padding };
}

function slashesBefore(text: string, quote: number, from: number): number {
  let start = quote;
  while (start > from && text[start - 1] === "\\") start -= 1;
  return quote - start;
}

/** Whether a quote after `slashes` backslashes can close a string whose opening quote had `escapes`: the rest are escaped backslashes. */
function closesAt(escapes: number, slashes: number): boolean {
  return slashes % (2 * (escapes + 1)) <= escapes;
}

/** The first quote from `from` on that can close a string opened with `escapes` backslashes, -1 when there is none. */
function closingQuote(text: string, from: number, escapes: number): number {
  let start = from;
  for (let quote = text.indexOf("\"", start); quote !== -1; quote = text.indexOf("\"", start)) {
    if (closesAt(escapes, slashesBefore(text, quote, start))) return quote;
    start = quote + 1;
  }
  return -1;
}

/** Whether the quote at `quote` closes the string open at `level`: what follows it is what JSON has there, the next member's whole name included. */
function closesJsonString(level: JsonLevel, text: string, quote: number): boolean {
  level.after.lastIndex = quote + 1;
  const next = regExpExec(level.after, text);
  if (next?.[1] === undefined) return next !== null;
  const nameEnd = closingQuote(text, quote + 1 + next[0].length, next[1].length - 1);
  const { name } = grammarOf(level.escapes);
  name.lastIndex = nameEnd + 1;
  return nameEnd === -1 || regExpExec(name, text) !== null;
}

/** What stands between the end of a string and the next member's name, in a document whose start was cut off. */
const NEXT_MEMBER = /(?:[\s}\]]|\\+[nrt])*,(?:[\s{[]|\\+[nrt])*(\\*")/y;

/** Whether the quote at `quote` closes a string of a document whose start was cut off: the next member's whole name follows it. */
function endsCutString(text: string, quote: number, escapes: number): boolean {
  NEXT_MEMBER.lastIndex = quote + 1;
  const next = regExpExec(NEXT_MEMBER, text);
  if (next?.[1]?.length !== escapes + 1) return false;
  const nameEnd = closingQuote(text, quote + 1 + next[0].length, escapes);
  const { name } = grammarOf(escapes);
  name.lastIndex = nameEnd + 1;
  return nameEnd !== -1 && regExpExec(name, text) !== null;
}

function grammarOf(escapes: number): JsonGrammar {
  return escapes === 0 ? JSON_GRAMMAR : HELD_JSON_GRAMMAR;
}

/** `text` with its white space and literals blanked, character by character ({@link JSON_MARKS}). */
function jsonMarks(text: string, { spaces }: JsonGrammar): string {
  const spaced = regExpReplace(text, spaces, (space: string) => " ".repeat(space.length));
  return regExpReplace(spaced, JSON_LITERALS, (literal: string) => "0".repeat(literal.length));
}

/**
 * Reads what stands between the last quote, before `from`, and the one whose backslashes start at `at`: whether a string of
 * `level`'s document opens there, or the first string of a new document, which may hold any brackets and literals before it.
 */
function openJsonString(level: JsonLevel, text: string, from: number, at: number, inValue: (at: number) => boolean): boolean {
  const written = text.slice(from, at);
  if (level.brackets.length === 0 && !written.includes("{") && !written.includes("[")) return false;
  const escapes = text.indexOf("\"", at) - at;
  const grammar = grammarOf(escapes);
  const gap = jsonMarks(written, grammar);
  let start = gap.length;
  while (start > 0 && JSON_MARKS.includes(gap[start - 1]!)) start -= 1;
  const last = gap.slice(start).trimEnd().slice(-1);
  const goesOn = start === 0 && level.brackets.length > 0;
  const brackets = openBrackets(gap.slice(start), goesOn ? level.brackets : []);
  level.brackets = [];
  if (brackets.length === 0 || last === "" || !"{[,:".includes(last)) return false;
  level.after = brackets[brackets.length - 1] === "[" ? grammar.item : last === ":" ? grammar.value : grammar.name;
  level.escapes = escapes;
  if (goesOn) {
    level.brackets = brackets;
    return true;
  }
  // Brackets alone, after a space or a mark, open a document; any other start does when its first string also ends in place.
  // A bracket in a value the rule masks is part of the value, unless white space stands before it.
  let bare = gap.length;
  while (bare > start && "{[ ".includes(gap[bare - 1]!)) bare -= 1;
  let endsInPlace: boolean | undefined;
  for (; start < gap.length; start += 1) {
    if (gap[start] !== "{" && gap[start] !== "[") continue;
    const before = start === 0 ? "\"" : gap[start - 1]!;
    if ((start < bare || !BEFORE_JSON.includes(before)) && !(endsInPlace ??= closesInPlace(level, text, at))) continue;
    if (before !== " " && inValue(from + start)) continue;
    level.brackets = openBrackets(gap.slice(start), []);
    return true;
  }
  level.escapes = -1;
  return false;
}

/** Whether the string that opens at `at` ends at the first quote that can close it. */
function closesInPlace(level: JsonLevel, text: string, at: number): boolean {
  const end = closingQuote(text, at + level.escapes + 1, level.escapes);
  return end !== -1 && closesJsonString(level, text, end);
}

/** `brackets`, brought up to date with the brackets in `marks`. */
function openBrackets(marks: string, brackets: string[]): string[] {
  for (const mark of marks) {
    if (mark === "{" || mark === "[") brackets.push(mark);
    else if (mark === "}" || mark === "]") brackets.pop();
  }
  return brackets;
}

/** The words before a credential in a header, which a rule for the name before them (`token=Bearer <value>`) reads as its value. */
const SCHEME_WORDS = new Set(["bearer", "basic", "token"]);
/** A longer name is not read: no rule of any surface reads one. */
const LONGEST_NAME = 256;

/** Whether what stands before a value names a secret: in a field (`DB_PASS`), in text or on a command line. */
function namesSecret(name: string): boolean {
  return name.length <= LONGEST_NAME && (isSensitiveSecretFieldName(name) || isCommandLineSecretName(name));
}

/** A name, with the quotes around it and the `:` or `=` after it, or the brackets that open a document. */
const NAME_OR_BRACKETS = /(\\{0,7}["'])?(?<![\w.-])([\w.-]+)(?:\\{0,7}["'])?([:=]?)|[{[]+(?=\\*"|\s|$)/g;
/** What follows a name that a value ends with, when that name has a value of its own. */
const SEPARATOR_FOLLOWS = /[ \t]*[:=]/y, SPACE_FOLLOWS = /\s/y;

/**
 * What `span`, found in the text as it is, masks when it goes on through a written line break (`\n`): all of it but the names
 * of secrets and the start of a document below the break, so that whatever reads the text next still finds them, and masks
 * the values they give away. `lines` is the text with real line breaks.
 */
function withoutNextNames(lines: string, span: SecretSpan): SecretSpan[] {
  const { start, end, marker } = span;
  let below = marker === PRIVATE_KEY_MARKER ? end : start;
  while (below < end && lines[below] !== "\n" && lines[below] !== "\t") below += 1;
  if (below === end) return [span];
  const spans: SecretSpan[] = [];
  let kept = start;
  const maskTo = (to: number): void => {
    let from = kept;
    while (from < to && isWhitespace(lines[from]!)) from += 1;
    let until = to;
    while (until > from && isWhitespace(lines[until - 1]!)) until -= 1;
    if (until > from) spans.push({ start: from, end: until, marker });
  };
  const follows = (pattern: RegExp): boolean => { pattern.lastIndex = end; return regExpExec(pattern, lines) !== null; };
  for (const { 0: whole, 1: quote, 2: name, 3: separator, index } of regExpMatchAll(lines.slice(below, end), NAME_OR_BRACKETS)) {
    const at = below + index;
    const isLast = at + whole.length === end;
    if (name === undefined || (quote?.endsWith("\"") === true && separator === ":")) {
      maskTo(at); // a document, or a member of one: it is masked by its keys
      return spans;
    }
    if (separator !== "" ? !namesSecret(name) : !isLast || !((SCHEME_WORDS.has(name.toLowerCase()) && follows(SPACE_FOLLOWS))
      || (namesSecret(name) && follows(name[0] === "-" ? SPACE_FOLLOWS : SEPARATOR_FOLLOWS)))) continue;
    maskTo(at);
    kept = at + whole.length;
  }
  maskTo(end);
  return spans;
}

/** The value after a name that a rule took for a value: after white space, in quotes or not. It starts with no mark that JSON has between strings, and a quote ends it, one spelled `\u0022` too. */
const VALUE_AFTER_NAME = /(\s+(?:\\{0,7}["'])?)[^\s"'`\\,;:=|&(){}[\]<>](?:[^\s"'`\\]|(?!\\{1,7}u0022)\\[^\s"'])*/y;
/** The same for a name whose `:` or `=` stands after it, or after the quote that closes it (then the value is in quotes too: a number may be a member's). */
const VALUE_AFTER_SEPARATOR = /([ \t]*[:=][ \t]*(?:\\{0,7}["'])?|\\{0,7}["'][ \t]*[:=][ \t]*\\{0,7}["'])[^\s"'`\\,;:=|&(){}[\]<>](?:[^\s"'`\\]|(?!\\{1,7}u0022)\\[^\s"'])*/y;
/** The credential after a scheme: long, or with a digit, so not a word of a sentence (`token=basic use only`). */
const VALUE_AFTER_SCHEME = /(\s+)(?:[\w.~+/=-]{8}|(?=[\w.~+/=-]{0,7}\d)[\w.~+/=-]{4})(?:[^\s"'`\\]|(?!\\{1,7}u0022)\\[^\s"'])*/y;

/** The rest of a word, as a rule that reads a value to the next white space or quote reads on over it. */
const REST_OF_WORD = /[^\s"']*/y;

/**
 * `spans`, in their order, with the value after each one that ends in a name of a secret (`sshpass -p password: <value>`) or in
 * a scheme (`token=Bearer <value>`): the name is masked as a value, so no later reader finds the value it gives away. The word
 * a span stands in may also end in such a name (`token=[redacted]|password: <value>`): a later rule for the name before the span
 * reads on over it, so the value after it is masked too when it has a digit. `lines` is `text` with real line breaks.
 */
function withValuesAfterNames(text: string, lines: string, spans: readonly SecretSpan[]): SecretSpan[] {
  const out: SecretSpan[] = [];
  let covered = 0;
  for (const span of spans) {
    out.push(span);
    if (span.end <= covered || span.marker === PRIVATE_KEY_MARKER) continue;
    for (let last: SecretSpan | undefined = span; last !== undefined; ) {
      REST_OF_WORD.lastIndex = last.end;
      const wordEnd = last.end + regExpExec(REST_OF_WORD, text)![0].length;
      let value = valueAfterName(text, lines, last.start, last.end);
      covered = Math.max(wordEnd, value?.end ?? 0);
      if (value === undefined && wordEnd > last.end) {
        value = valueAfterName(text, lines, last.start, wordEnd);
        covered = Math.max(wordEnd, value?.end ?? 0);
        if (value !== undefined && !hasDigit(text.slice(value.start, value.end))) value = undefined;
      }
      if (value !== undefined) out.push(...withoutNextNames(lines, value));
      last = value;
    }
  }
  return out;
}

/** The value of the name, or after the scheme, that `text` has right before `end` and after `start`. */
function valueAfterName(text: string, lines: string, start: number, end: number): SecretSpan | undefined {
  let nameEnd = end;
  const separated = ":=".includes(text[end - 1]!);
  if (separated) nameEnd -= 1;
  while (separated && nameEnd > start && "\"'\\".includes(text[nameEnd - 1]!)) nameEnd -= 1;
  let nameStart = nameEnd;
  while (nameStart > start && nameEnd - nameStart <= LONGEST_NAME && isNameChar(lines[nameStart - 1]!)) nameStart -= 1;
  if (nameStart === nameEnd) return undefined;
  const name = lines.slice(nameStart, nameEnd);
  const read = (pattern: RegExp): SecretSpan | undefined => {
    pattern.lastIndex = end;
    const value = regExpExec(pattern, text);
    if (value === null) return undefined;
    const gap = value[1]!;
    const joined = !["\"", "'", "\n"].some((mark) => gap.includes(mark)); // one stretch, or two with the quote or the line break between them
    return { start: joined ? end : end + gap.length, end: endThroughQuotes(text, end + value[0]!.length), marker: REDACTED_PLACEHOLDER };
  };
  const credential = !separated && SCHEME_WORDS.has(name.toLowerCase()) ? read(VALUE_AFTER_SCHEME) : undefined;
  if (credential !== undefined) return credential;
  return namesSecret(name) ? read(separated || name[0] === "-" ? VALUE_AFTER_NAME : VALUE_AFTER_SEPARATOR) : undefined;
}

let digitTest: ((value: string) => boolean) | undefined;
const hasDigit = (value: string): boolean => (digitTest ??= regExpTester(/\d/))(value);
let nameCharTest: ((value: string) => boolean) | undefined;
const isNameChar = (value: string): boolean => (nameCharTest ??= regExpTester(/^[\w.-]$/))(value);
/**
 * The rules of a surface that has its own, as the `[start, end]` offsets of what they mask in a text. They read the text the
 * shared rules read, before any rule masks a thing, so no rule takes the name that another one needs to find its value.
 */
export type SecretFinder = (text: string) => ReadonlyArray<readonly [start: number, end: number]>;
/** A quote, escaped or not, or spelled as JSON may spell it. */
const WRITTEN_QUOTE = /(?<!\\)\\*["']|\\{1,7}u0022/g;
/**
 * What `find` finds in `text`, without the quotes in it and without half of an escape, so JSON in the text still parses. The
 * bare value of a member (`"token": null`) is left to the reading by key, which knows how a member's value is written.
 */
function ownSpans(find: SecretFinder, text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const [first, last] of find(text)) {
    const start = first - slashesBefore(text, first, 0);
    if (isMemberValue(text, start)) continue;
    const end = text[last] === "\"" || text[last] === "'" ? last + 1 : last;
    let from = start;
    for (const { 0: quote, index } of regExpMatchAll(text.slice(start, end), WRITTEN_QUOTE)) {
      spans.push({ start: from, end: start + index, marker: REDACTED_PLACEHOLDER });
      from = start + index + quote.length;
    }
    spans.push({ start: from, end, marker: REDACTED_PLACEHOLDER });
  }
  return spans;
}
/** Whether what starts at `start` is the bare value of a member: right after a name in quotes and its colon. */
function isMemberValue(text: string, start: number): boolean {
  let at = start;
  while (at > 0 && isWhitespace(text[at - 1]!)) at -= 1;
  if (text[at - 1] !== ":") return false;
  at -= 1;
  while (at > 0 && isWhitespace(text[at - 1]!)) at -= 1;
  return text[at - 1] === "\"";
}
/** What an assigned value goes on with after a backslash that is no written line break, tab or `\u0022`. */
const AFTER_BACKSLASHES = /(?:\\+[^\s"'\\nrtu&,;|()[\]{}<>][^\s"'\\&,;|()[\]{}<>]*)*/y;
function endThroughBackslashes(text: string, end: number): number {
  AFTER_BACKSLASHES.lastIndex = end;
  return end + regExpExec(AFTER_BACKSLASHES, text)![0].length;
}
/** Whether a name stands in quotes, as it does in JSON, so what replaces its value has to be a string too. */
function isJsonSecret(secret: YamlSecret | undefined): boolean {
  return secret?.marker[0] === "\"";
}
const JSON_STRING = /"(?:[^"\\]|\\[^])*"/y;
/** Where the value at `start` of a line of JSON ends: a string at its own quote, any other before the comma after it. */
function jsonValueSpan(line: string, start: number): readonly [start: number, end: number] {
  const end = line.trimEnd().length;
  JSON_STRING.lastIndex = start;
  const string = regExpExec(JSON_STRING, line);
  if (string !== null && ["", ","].includes(line.slice(start + string[0].length).trim())) return [start, start + string[0].length];
  return [start, end > start && line[end - 1] === "," && line[start] !== "[" ? end - 1 : Math.max(start, end)];
}
/** A marker, a member's name with its colon, a string, a bracket, or a bare value of a list in JSON. */
const JSON_LIST_PART = /\[(?:redacted|REDACTED[^\]]*)\]|"(?:[^"\\]|\\[^])*"\s*:|"(?:[^"\\]|\\[^])*(?:"|\\?$)|[[\]{}]|[^\s"{}[\],:](?:[^"{}[\],]*[^\s"{}[\],])?/g;
const JSON_READABLE = /^(?:\[(?:redacted|REDACTED).*|".*"\s*:|-?[\d.]+(?:[eE][+-]?\d+)?|true|false|null)$/s;
/** One line of a list in JSON with its strings and bare words masked, and how many more brackets it opens than it closes. */
function maskJsonList(line: string): { readonly text: string; readonly opened: number } {
  let opened = 0;
  const text = regExpReplace(line, JSON_LIST_PART, (part: string) => {
    if (part === "[" || part === "{") opened += 1;
    else if (part === "]" || part === "}") opened -= 1;
    else if (!regExpTest(JSON_READABLE, part)) return `"${REDACTED_PLACEHOLDER}"`;
    return part;
  });
  return { text, opened };
}
/**
 * The source of a pattern for what may follow `-u` or `--user` and is no `user:password`: a time format (`date -u +%H:%M`), or
 * the ids a container runs as (`docker run --user 1000:1000`), which are a login for `curl`.
 */
function noUserAndPassword(): string {
  return String.raw`(?!\+|[a-z][a-z0-9+.-]*:\/\/|\[redacted|\[REDACTED|\d{1,10}:\d{1,10}(?=[\s'"\\]|$)(?<!\bcurl\b[^\n]{0,256}))`;
}
const LAST_PARAMETER = /&(?:amp;)?([\w.-]{1,64})=$/;
const PARAMETER_VALUE = /(?:[^&\s"'\\]|\\+[^\s"'\\nrtu])*/y;
/** The parameter a value was read into (`session_key=<value>&private_key=<value>`), when its name is one of a secret: where it starts, and its own value. */
function nextSecretParameter(text: string, { start, end }: { readonly start: number; readonly end: number }): { readonly name: number; readonly value: number; readonly end: number } | undefined {
  if (text[end - 1] !== "=") return undefined;
  const from = Math.max(start, end - 72);
  const parameter = regExpExec(LAST_PARAMETER, text.slice(from, end));
  if (parameter === null || !namesSecret(parameter[1]!)) return undefined;
  PARAMETER_VALUE.lastIndex = end;
  return { name: from + parameter.index, value: end, end: end + regExpExec(PARAMETER_VALUE, text)![0].length };
}
/** {@link commandLineSecretFindings} for every name that {@link isCommandLineSecretName} knows, in one pass over the text. */
const COMMAND_LINE_NAME = new RegExp( // a whole run of name characters, read once (its name is judged below, in linear time)
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)([ \t]+)` +
    String.raw`(?=(["']?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})\3(?![A-Za-z0-9+/_.~!@#$%^&*=-]))`,
  "gi"
);
function commandLineFindings(text: string): GuardFinding[] {
  const candidates = regExpMatchAll(text, COMMAND_LINE_NAME).flatMap(({ 0: whole, 1: name, 3: quote, 4: value, index }) =>
    name === undefined || value === undefined || !isCommandLineSecretName(name) ? [] : [{ start: index + whole.length + (quote ?? "").length, name: withoutLeadingDashes(name), value }]);
  if (candidates.length === 0) return [];
  const judged = new Set(assignedValueFindings(candidates.map(({ name, value }) => `${name}=${value}`).join("\n")).map((finding) => finding.span?.start)); // one line each, one pass
  let line = 0;
  return candidates.flatMap(({ start, name, value }) => {
    const at = line + name.length + 1;
    line += name.length + value.length + 2;
    return judged.has(at) ? [{ detector: "secret.assigned-value", class: "secret" as const, span: { start, end: start + value.length }, redactedPreview: `…(${value.length} chars)` }] : [];
  });
}

const SHORT_AMBIGUOUS_STARTS = new Set(["k_live_", "gh", "pat", "re_", "shp", "dapi", "fc-", "m0-", "sk_", "sk-", "dp."]);
const KEY_LITERAL_STRINGS: readonly string[] = [...new Set([
  ...[...KEY_STARTS, ...NAMED_KEYS].flatMap(({ start }) =>
    start === "k_live_" ? ["sk_live_", "rk_live_"] : start === "gh" ? ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] : SHORT_AMBIGUOUS_STARTS.has(start) ? [] : [start]
  ),
  "shpat_", "shpca_", "shppa_", "shpss_", "shpua_", "dp.pt.", "dp.ct.", "dp.sa.", "dp.scim.", "dp.audit.", "dp.st.", "eyJ"
])];
const hasShortKeyHint = regExpTester(/(?:^|[^A-Za-z0-9_])(?:re_[A-Za-z0-9]{8}_[A-Za-z0-9]{24}|fc-[0-9a-f]{32}|m0-[A-Za-z0-9]{40}|dapi[0-9a-f]{32}|sk_[0-9a-f]{48}|dp\.(?:pt|ct|sa|scim|audit|st)\.|sk-[A-Za-z0-9][A-Za-z0-9_-]{16})|sk-[A-Za-z0-9]{32}|pat[A-Za-z0-9]{14}\./);
const hasBehindSkHint = regExpTester(/[A-Za-z0-9_]sk-[A-Za-z0-9]{32}/);
function hasKeyStartString(text: string): boolean {
  for (const start of KEY_LITERAL_STRINGS) {
    if (text.includes(start)) return true;
  }
  return (text.includes("re_") || text.includes("fc-") || text.includes("m0-") || text.includes("dapi") || text.includes("sk_") || text.includes("sk-") || text.includes("dp.") || text.includes("pat")) && hasShortKeyHint(text);
}
function hasKeyBehindWordCandidate(text: string): boolean {
  for (let i = 0; i < KEY_LITERAL_STRINGS.length; i += 1) {
    const start = KEY_LITERAL_STRINGS[i]!;
    const at = text.indexOf(start);
    if (at > 0 && isWordByte(text.charCodeAt(at - 1))) return true;
    if (at !== -1 && text.includes(start, at + 1)) return true;
  }
  return text.includes("sk-") && hasBehindSkHint(text);
}
function isWordByte(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code === 95 || (code >= 97 && code <= 122);
}
const hasLongTokenRun = regExpTester(/[A-Za-z0-9_-]{18}|eyJ[A-Za-z0-9_-]{8}\.|(?:ABSK|fm1a_|fm1r_|fm2_|ops_eyJ|sntrys_eyJ|glc_eyJ|bedrock-api-key-)/);
const hasKeySepFollowed = regExpTester(/[+/.-][A-Za-z0-9]/);
/** Fast necessary precheck before running the heavy lookbehind patterns in {@link holdsAnother}. */
function mayHoldAnotherKey(keys: RegExp, text: string): boolean {
  return hasLongTokenRun(text) && hasKeySepFollowed(text) && hasKeyStartString(text) && holdsAnother.get(keys)!(text);
}
