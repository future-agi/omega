/**
 * What a credential VALUE looks like — the one predicate both scrubbers ask.
 *
 * Redaction used to key on the NAME alone: a field called `token`, `secret` or `credentials` had its
 * value replaced, whatever the value was. That erased the product's own instructions. `/readiness`
 * renders `<answers.json>`, `<file>` and `<dir>` as the placeholders a user must fill in, and the
 * JSON view returned 327 `"token":"[redacted]"` fields instead; `/profiles export` printed
 * `tokenBudget=[redacted]` and `credentials=[redacted]` INTO a payload it had signed unredacted, so
 * the signature no longer matched what was on screen. Nothing sensitive was protected in either
 * case — a placeholder in angle brackets and the number `1000` are not key material.
 *
 * So the key name is treated as EVIDENCE, not as a verdict. A value is hidden when it looks like a
 * credential, or when the key names one and the value is not provably harmless. Key material has a
 * recognisable shape (a vendor prefix, a JWT, a long high-entropy blob); a placeholder, a filesystem
 * path, a number, a URL without userinfo and a protocol id do not, and each is something the
 * operator needs to read. Whitespace alone proves nothing: a passphrase can be a whole sentence.
 *
 * One concern, one file: the shapes. `local-diagnostics.ts` applies it to free text, and
 * `tui/error-safety.ts` applies it to parsed JSON, so the two can never drift apart.
 */
import { regExpTest } from "../own-fields.js";

/**
 * JSON keys whose value is presumed to be key material. Normalised (lowercase, punctuation removed)
 * before lookup, so `api_key`, `apiKey` and `API-KEY` are one entry.
 */
const SENSITIVE_KEY_NAMES: ReadonlySet<string> = new Set([
  "apikey", "apikeys", "secret", "secrets", "password", "passwords", "passwd", "pwd",
  "passphrase", "passphrases",
  "passphrasecret", // PASSPHRASECRET overlaps passphrase/secret; the free-text rules match it too.
  "authorization", "accesskey", "accesskeys", "privatekey", "privatekeys", "clientsecret",
  "credential", "credentials", "token", "accesstoken", "refreshtoken", "idtoken", "oauthtoken",
  "bearertoken"
]);

/** Vendor-issued key shapes. A match is proof on its own — no key name required. */
const KNOWN_SECRET_SHAPE_RE =
  /^(?:sk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u;

/** Shortest opaque blob treated as key material on entropy alone (real keys are far longer). */
const MIN_OPAQUE_LENGTH = 24;

/** Shortest all-hex blob treated as key material (a 128-bit key is 32 hex characters). */
const MIN_HEX_LENGTH = 32;

/** A protocol / version identifier — `omega-profiles/v1`, `omega-chat-agent-inventory/v0`. */
const PROTOCOL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/v?\d[\w.-]*$/u;

/** A semver / OCI container image tag with optional sha256 digest — `1.4.2`, `1.4.2@sha256:<64hex>`, `latest@sha256:...` (M10K-011). */
const OCI_IMAGE_TAG_RE = /^(?:v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?|latest|stable|alpine|slim)(?:@sha256:[0-9a-f]{64})?$/iu;

/** An ISO-8601 timestamp or plain date. */
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/u;

/** A scalar that carries no secret: a number, also in groups of three as code writes it (`200_000`), a boolean, a null. */
const PLAIN_SCALAR_RE = /^(?:-?(?:\d{1,3}(?:_\d{3})+|\d+)(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null)$/u;

/**
 * A documentation placeholder: the three bracket conventions a CLI uses for "you fill this in".
 * `/readiness` prints `<answers.json>`, `<file>`, `<dir>`, `[command]`, `<task>` and `<id>` as the
 * runbook's fill-in slots — every one of them lived under a field named `token`.
 */
const PLACEHOLDER_RE = /^(?:<[^<>]*>|\[[^[\]]*\]|\{[^{}]*\})$/u;

/**
 * This module's own output. A square-bracket placeholder shape, but NOT something to preserve: an
 * earlier rule already replaced key material here, and a later rule must be free to normalise it
 * (`api_key=[redacted-key]` → `api_key=[redacted]`) rather than treat the marker as a fill-in slot.
 */
const REDACTION_MARKER_RE = /^\[redacted[\w-]*\]$/iu;

/** What is left of a value when a regex sweep stops at JSON punctuation (`"credentials":[`). */
const STRUCTURAL_RE = /^[[\]{}(),;:]+$/u;

/**
 * an environment-variable NAME for a credential (`OPENROUTER_API_KEY`, `GITHUB_TOKEN`) is a
 * pointer to the secret, not the secret. Code such as `api_key_set = 'OPENROUTER_API_KEY' in os.environ`
 * must reach the approval card intact. Only upper-snake names ending in a credential word qualify.
 */
const CREDENTIAL_ENV_NAME_RE =
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_?KEYS?|KEYS?|TOKENS?|SECRETS?|PASSWORDS?|PASS(?:PHRASE)?|PWD|CREDENTIALS?|AUTH)$/u;

/**
 * a code expression that READS a credential from the environment (`os.environ[`,
 * `len(os.environ[`, `os.getenv(`, `process.env.OPENAI_API_KEY`, `os.Getenv(`, `ENV[`). It names where the
 * secret lives; it is not key material. The whole value must be the lookup: after it only an optionally
 * quoted variable name and closing brackets may follow, so a fallback secret (`process.env.T||<secret>`,
 * `ENV[x]||<secret>`, `getenv(x)?x:<secret>`, `os.getenv("X")or"<secret>"`) or `ENV.<secret>` stays hidden.
 */
const ENV_LOOKUP_EXPRESSION_RE =
  /^(?:[A-Za-z_$][\w$]*\()*(?:(?:os\.environ(?:\.get)?|os\.getenv|os\.Getenv|getenv|process\.env|import\.meta\.env|Deno\.env\.get|System\.getenv|std::env::var|env::var)(?:[.[(]|$)|ENV(?:\[|\.fetch\(|$))\\?["']?[\w$.-]*\\?["']?[\])]*(?:\.(?:trim|strip|lstrip|rstrip|toLowerCase|toUpperCase|lower|upper|length|size)\b(?:\(\))?)*;?$/u;

/** Strip the quoting a scrubber's capture may have carried along with the value. */
function bareValue(value: string): string {
  const opened = value.trim().replace(/^\\?["']/u, "");
  const closing = /\\?["']$/u.exec(opened.slice(-2)); // only the end: a value can be a very long text
  return (closing === null ? opened : opened.slice(0, -closing[0].length)).trim();
}

/** True when `key` names something that is presumed to hold a credential. */
export function isCredentialKeyName(key: string): boolean {
  return SENSITIVE_KEY_NAMES.has(key.toLowerCase().replace(/[^a-z0-9]/gu, ""));
}

/** A vendor prefix, a JWT or a long hex blob: the part of {@link looksLikeSecretValue} that a value's first characters mostly settle. */
export function hasSecretShape(value: string): boolean {
  return isShaped(bareValue(value));
}

function isShaped(v: string): boolean {
  return KNOWN_SECRET_SHAPE_RE.test(v) || (v.length >= MIN_HEX_LENGTH && /^[A-Fa-f0-9]+$/u.test(v));
}

/**
 * Positive evidence: this value IS key material, whatever it is called. A vendor prefix, a JWT, a
 * long hex blob, or a long mixed-case alphanumeric blob.
 */
export function looksLikeSecretValue(value: string): boolean {
  const v = bareValue(value);
  return isShaped(v) || ( // no pattern in here lets a blank in
    v.length >= MIN_OPAQUE_LENGTH
    && /^[A-Za-z0-9+/=_.~-]+$/u.test(v)
    && /[a-z]/u.test(v) && /[A-Z]/u.test(v) && /\d/u.test(v)
  );
}

/** The first letters that vendors give their keys. After `gsk_`, `hf_` and `fw_` comes one run of letters and digits. */
export const KNOWN_KEY_START =
  /^(?:(?:sk|csk|xai|pplx|nvapi)-|AIza|eyJ|tgp_v1_|github_pat_|gh[opsu]_|(?:gsk|hf|fw)_[A-Za-z0-9]+$)/u;

/** The first letters by which a pasted key is known, whatever their case (`looksLikePastedCredential`, vendor-argument.ts). */
export const PASTED_KEY_START =
  /^(?:sk-|pk-|rk_|sk_(?:live|test)_|whsec_|gh[pousr]_|glpat-|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-|eyJ[A-Za-z0-9_-]{8,}\.)/iu;

/** Either of the two, and `sk_`, `up_` and `pk_live_` before one run, in any case: a name may have been put in lower case. */
const ANY_KEY_START = new RegExp(
  `${KNOWN_KEY_START.source}|${PASTED_KEY_START.source}|^(?:sk|up|pk_live|pk_test)_[A-Za-z0-9]+$`,
  "iu",
);

/** Words written together: `LiteLLMProxy`, `openAiApiKey`. Each has a vowel or is an abbreviation of 2 to 4 capitals. */
const JOINED_WORDS =
  /^[a-z]*(?:[A-Z]{2,4}(?=[A-Z][a-z]|$)|(?=[A-Z][a-z]*[aeiouy]|[AEIOUY])[A-Z][a-z]+)+$/u;

/** Whether 10 letters or more go from capitals to small ones and back as often as a generated value does. */
function mixesCapitals(v: string): boolean {
  const letters = v.replace(/[^A-Za-z]/gu, "");
  const changes = letters.match(/[a-z](?=[A-Z])|[A-Z](?=[a-z])/gu)?.length ?? 0;
  return letters.length >= 10 && changes * 4 >= letters.length && !regExpTest(JOINED_WORDS, letters);
}

/**
 * Whether a short word that should be a NAME (a provider, a variable) may be a key instead. It takes less evidence than
 * {@link looksLikeSecretValue}: the first letters of a key are enough, and so are 6 digits in a row, or capitals, small
 * letters and digits mixed as a generated value mixes them. `CliProxy`, `my-gateway-2` and `gpt-4.1-mini` are names. Ask
 * about the word as it was typed: in lower case the capitals tell nothing.
 */
export function mayBeKeyValue(word: string): boolean {
  const v = bareValue(word);
  if (looksLikeSecretValue(v) || regExpTest(ANY_KEY_START, v) || /\d{6}/u.test(v) || mixesCapitals(v)) return true;
  if ((v.match(/\d+/gu)?.length ?? 0) >= 5) return true;
  return v.split(/[^A-Za-z0-9]+/u).some((part) =>
    part.length >= 32 || (part.length >= 12 && /[A-Za-z]/u.test(part) && (part.match(/\d+/gu)?.length ?? 0) >= (part.length >= 16 ? 1 : 2)));
}

/**
 * Negative evidence: this value cannot be key material, so redacting it only destroys information
 * the operator needs. A POINTER to a credential (a path, a placeholder) is not the credential —
 * the separate home-path rules already anonymise the private part of a path. A multi-word value
 * can still be a passphrase; whitespace is not evidence that a credential value is harmless.
 */
export function isNotSecretValue(value: string): boolean {
  const v = bareValue(value);
  if (v.length === 0) return true;
  if (STRUCTURAL_RE.test(v)) return true;                    // `[`, `{` — a sweep that stopped early
  if (PLAIN_SCALAR_RE.test(v)) return true;                  // 1000, true, null
  if (REDACTION_MARKER_RE.test(v)) return false;             // already redacted — let the sweep normalise it
  if (PLACEHOLDER_RE.test(v)) return true;                   // <answers.json>, <file>, [command], {name}
  if (/^\.{3}$|^…$/u.test(v)) return true;                   // an elided example
  if (v.startsWith("/") || v.startsWith("~") || v.startsWith("./") || v.startsWith("../")) return true;
  if (/^[A-Za-z]:[\\/]/u.test(v)) return true;               // C:\path
  if (/^(?:PATH_TO|path\/to|your[_-])/iu.test(v)) return true; // PATH_TO_KEY, your-key.json
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(v) && !/^[^/]*\/\/[^/@]*@/u.test(v)) return true; // a URL with no userinfo
  if (PROTOCOL_ID_RE.test(v)) return true;
  if (OCI_IMAGE_TAG_RE.test(v)) return true;
  if (TIMESTAMP_RE.test(v)) return true;
  if (CREDENTIAL_ENV_NAME_RE.test(v)) return true;         // OPENROUTER_API_KEY — the name, not the key
  if (ENV_LOOKUP_EXPRESSION_RE.test(v)) return true;       // os.environ[, len(os.environ[, process.env.X
  // An argument-free Omega CLI TEMPLATE is harmless: <=120 characters, exactly `omega`, one or
  // more lowercase ASCII subcommand words, then one or more long flags (letters/hyphens only).
  // Split on single ASCII spaces; no other whitespace, digits, quotes, `=`, placeholders or values.
  // Inspect the raw value, not bareValue's trimmed/unquoted copy, so those constraints stay exact.
  if (value.length <= 120 && !/[^\S ]/u.test(value)) {
    const tokens = value.split(" ");
    const firstFlag = tokens.findIndex((token) => token.startsWith("--"));
    if (tokens[0] === "omega"
      && firstFlag > 1
      && tokens.slice(1, firstFlag).every((token) => /^[a-z][a-z-]*$/u.test(token))
      && tokens.slice(firstFlag).every((token) => /^--[a-z][a-z-]*$/u.test(token))) return true;
  }
  return false;
}

/**
 * The verdict for a value whose KEY already names a credential (`token=…`, `"credentials": …`).
 * Real key material always goes; everything else goes UNLESS it is provably harmless. The key name
 * still carries the benefit of the doubt, so an unrecognised opaque word like `opaque-value` is
 * still hidden — only the shapes that demonstrably are not secrets survive.
 */
export function credentialValueMustBeHidden(value: string): boolean {
  return looksLikeSecretValue(value) || !isNotSecretValue(value);
}
