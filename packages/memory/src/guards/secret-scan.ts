/**
 * Deterministic secret + PII detectors for the memory write path (PM-PRD 4B.3).
 *
 * WHY: secrets-in-memory is memory poisoning with a different payload - a credential appended
 * today resurfaces in a future context window and exfiltrates itself. The PRD is explicit:
 * writes matching configured secret detectors are refused by the default gate before append to a queue
 * or log surface. That forces two properties on this file: (1) detection is PURE and LOCAL - no
 * network, no model, only high-signal shapes (provider key prefixes, PEM armor, JWT structure,
 * credentials embedded in URLs) plus basic PII (email, E.164 phone, Luhn-valid card numbers);
 * (2) every finding carries only a truncated preview, and {@link redactFindings} produces a copy
 * of the input with every secret/PII span replaced, so downstream surfaces (refusal events,
 * quarantine records, the appended redacted copy) contain masked detected spans; unrecognized values can remain.
 *
 * Honest limits: shape-based detection cannot catch entropy-only secrets (a random hex blob with
 * no prefix and no secret-like name next to it; named assignments are caught by assignedSecretDetector),
 * and PII detection here is the basic tier (email/phone/card), not a full policy
 * engine. That is why 4B.3 composes with source-based trust ceilings - a clean scan is never a
 * trust grant.
 */

import type { GuardDetector, GuardFinding, GuardSpan } from "./types.js";

/** How many leading characters of a match a preview may reveal. */
const PREVIEW_PREFIX = 4;
/** Matches shorter than this reveal no prefix at all (too much of the value would leak). */
const MIN_LENGTH_FOR_PREFIX = 9;

/** Build the safe preview for a matched value: short prefix + length, never the full value. */
export function redactedPreviewOf(value: string): string {
  if (value.length < MIN_LENGTH_FOR_PREFIX) {
    return `…(${value.length} chars)`;
  }
  return `${value.slice(0, PREVIEW_PREFIX)}…(${value.length} chars)`;
}

/** Luhn checksum used to separate real card-number shapes from arbitrary digit runs. */
export function luhnValid(digits: string): boolean {
  if (!regExpTest(/^\d{13,19}$/, digits)) {
    return false;
  }
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Zero-width and invisible Unicode characters that can split a secret without changing its visual rendering. */
function isInvisibleSecretCharCode(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0
  );
}

/**
 * A text that a scan reads without some of its characters: the pieces that it keeps, and where each of them begins in what is
 * read and in the text. One entry for a piece and none for a character: a command can print 32 MB.
 */
class KeptPieces {
  readonly #text: string;
  readonly #pieces: string[] = [];
  readonly #readFrom: number[] = [];
  readonly #textFrom: number[] = [];
  #length = 0;

  constructor(text: string) {
    this.#text = text;
  }

  keep(start: number, end: number): void {
    if (end <= start) return;
    this.#pieces.push(this.#text.slice(start, end));
    this.#readFrom.push(this.#length);
    this.#textFrom.push(start);
    this.#length += end - start;
  }

  joined(): string {
    return this.#pieces.join("");
  }

  /** The place in the text of the character at `index` of what is read. */
  origin(index: number): number {
    let low = 0;
    let high = this.#readFrom.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.#readFrom[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    return this.#textFrom[low]! + index - this.#readFrom[low]!;
  }
}

let lastStripInput: string | undefined;
let lastStripResult: { readonly clean: string; readonly origin?: KeptPieces } | undefined;

/**
 * Strip invisible/zero-width Unicode characters while preserving a UTF-16 offset map back into `text`.
 * Fast-paths to the original string with zero allocations when no invisible character is present,
 * and caches the most recent scan input so multi-detector passes strip at most once per scan.
 */
function stripInvisibleForSecretScan(text: string): { readonly clean: string; readonly origin?: KeptPieces } {
  if (text === lastStripInput && lastStripResult !== undefined) {
    return lastStripResult;
  }
  let firstInvisible = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (isInvisibleSecretCharCode(text.charCodeAt(i))) {
      firstInvisible = i;
      break;
    }
  }
  if (firstInvisible === -1) {
    const result = { clean: text };
    lastStripInput = text;
    lastStripResult = result;
    return result;
  }
  const kept = new KeptPieces(text);
  let start = 0;
  for (let i = firstInvisible; i < text.length; i += 1) {
    if (isInvisibleSecretCharCode(text.charCodeAt(i))) {
      kept.keep(start, i);
      start = i + 1;
    }
  }
  kept.keep(start, text.length);
  const result = { clean: kept.joined(), origin: kept };
  lastStripInput = text;
  lastStripResult = result;
  return result;
}

function mapSpanToOrigin(start: number, end: number, origin: KeptPieces | undefined): GuardSpan {
  if (origin === undefined) {
    return { start, end };
  }
  const rawStart = origin.origin(start);
  return { start: rawStart, end: end > start ? origin.origin(end - 1) + 1 : rawStart };
}

const isLineBreak = (code: number): boolean => code === 13 || code === 10;
const isBlank = (code: number): boolean => code === 32 || code === 9;

const isWordEnd = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;

/** Rows are joined up to here, because the pattern engine cannot read a word of many megabytes; a token that is open there goes on, up to twice as far. */
const LONG_ENOUGH = 1_000_000;
/** No token is as long. */
const LONGEST_TOKEN = 65_536;

const isTokenPart = (code: number): boolean => isWordEnd(code) || code === 0x2d || code === 0x2e;

/** Whether the text from `at` on begins with `letters`, when it is read without its line breaks. */
function goesOnWith(letters: string, text: string, at: number): boolean {
  let i = at;
  for (const letter of letters) {
    while (i < text.length && (isLineBreak(text.charCodeAt(i)) || isBlank(text.charCodeAt(i)))) i += 1;
    if (text[i] !== letter) return false;
    i += 1;
  }
  return true;
}

/**
 * How many characters lie between the last beginning of a JWT in the word that ends at `end` and that place, when the word
 * is read without its line breaks. Undefined when it holds none, so that no token can go on in the row that begins at `next`.
 */
function openTokenLength(text: string, from: number, end: number, next: number): number | undefined {
  let length = 0;
  let after = "";
  for (let i = end - 1; i >= from && length < LONGEST_TOKEN; ) {
    if (isTokenPart(text.charCodeAt(i))) {
      after = text[i]! + after.slice(0, 2);
      length += 1;
      i -= 1;
      if (after === "eyJ") return length;
      // The beginning itself can be broken. Many a word ends with "e", so only the next row tells.
      if (length < 3 && "eyJ".startsWith(after) && goesOnWith("eyJ".slice(length), text, next)) return length;
      continue;
    }
    let isBroken = false;
    const gap = i;
    while (i >= from && (isLineBreak(text.charCodeAt(i)) || isBlank(text.charCodeAt(i)))) {
      isBroken ||= isLineBreak(text.charCodeAt(i));
      i -= 1;
    }
    if (i === gap || !isBroken) return undefined;
  }
  return undefined;
}

/**
 * `text` without its line breaks and the spaces and tabs around them, so secrets split across lines (such as multi-line
 * JWTs) are still detected in linear time. `keepsTokenStarts`: a line that begins like a JWT keeps the break in front of it, below one that ends with a letter.
 */
function collapseLineBreaksForSecretScan(text: string, keepsTokenStarts: boolean): { readonly collapsed: string; readonly origin: KeptPieces } {
  const kept = new KeptPieces(text);
  let joined = 0;
  /** Where the rows that are joined now begin, and how long they are when it is looked again whether to end them. */
  let from = 0;
  let look = LONG_ENOUGH;
  for (let i = 0; i < text.length; ) {
    const start = i;
    while (i < text.length && !isLineBreak(text.charCodeAt(i))) i += 1;
    let end = i;
    if (i < text.length) while (end > start && isBlank(text.charCodeAt(end - 1))) end -= 1;
    kept.keep(start, end);
    joined += end - start;
    const at = i;
    while (i < text.length && (isLineBreak(text.charCodeAt(i)) || isBlank(text.charCodeAt(i)))) i += 1;
    if (at >= text.length) continue;
    let isEnded = keepsTokenStarts && end > start && isWordEnd(text.charCodeAt(end - 1)) && text.startsWith("eyJ", i);
    if (!isEnded && joined > look) {
      const open = joined > 2 * LONG_ENOUGH ? undefined : openTokenLength(text, from, end, i);
      isEnded = open === undefined;
      // Until the token would be too long, or in the next row where its beginning is broken.
      look = joined + (open === undefined || open < 3 ? 0 : LONGEST_TOKEN - open);
    }
    if (isEnded) {
      kept.keep(at, at + 1);
      joined = 0;
      from = i;
      look = LONG_ENOUGH;
    }
  }
  return { collapsed: kept.joined(), origin: kept };
}

/** Build a detector from a regex whose every match is a finding, or every match that holds `mark`. */
function regexDetector(id: string, klass: "secret" | "pii", pattern: RegExp, mark = ""): GuardDetector {
  return {
    id,
    class: klass,
    scan(text: string): readonly GuardFinding[] {
      const { clean, origin } = klass === "secret" ? stripInvisibleForSecretScan(text) : { clean: text, origin: undefined };
      const findings: GuardFinding[] = [];
      // regExpMatchAll matches on its own copy of the pattern, made through the getters captured at load.
      for (const match of regExpMatchAll(clean, pattern)) {
        const value = match[0];
        if (match.index === undefined || value.length === 0 || !value.includes(mark)) {
          continue;
        }
        findings.push({
          detector: id,
          class: klass,
          span: mapSpanToOrigin(match.index, match.index + value.length, origin),
          redactedPreview: redactedPreviewOf(value)
        });
      }
      return findings;
    }
  };
}

const JWT_COMPACT_PATTERN = /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
/** How a JWT begins, with whatever {@link collapseLineBreaksForSecretScan} may take out of it. */
const JWT_START_ACROSS_LINES = /e[ \t\r\n]*y[ \t\r\n]*J/;
/** A line that begins like a JWT below one that ends with a letter: joined, they are one word, and the JWT does not begin it. */
const JWT_BELOW_A_WORD = /[A-Za-z0-9_][ \t]*[\r\n][ \t\r\n]*eyJ/;
const JWT_SPACED_DOT_PATTERN = /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{4,}[ \t]*\.[ \t]*[A-Za-z0-9_-]{4,}[ \t]*\.[ \t]*[A-Za-z0-9_-]{4,}\b/g;

/** Whether the first part of a JWT names the way it was signed, as every one does. */
function isTokenHeader(part: string): boolean {
  try {
    return atob(part.replaceAll("-", "+").replaceAll("_", "/")).includes('"alg"');
  } catch {
    return false;
  }
}

/**
 * JWT detector: catches standard JWTs, JWTs padded with zero-width/invisible characters, JWTs with
 * whitespace around segment dots, and JWTs wrapped/split across multiple lines.
 */
const jwtDetector: GuardDetector = {
  id: "secret.jwt",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const { clean, origin } = stripInvisibleForSecretScan(text);
    const findings: GuardFinding[] = [];
    const seen = new Set<string>();
    const record = (span: GuardSpan, value: string): void => {
      const key = `${span.start}:${span.end}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({
        detector: "secret.jwt",
        class: "secret",
        span,
        redactedPreview: redactedPreviewOf(value)
      });
    };
    for (const match of regExpMatchAll(clean, JWT_SPACED_DOT_PATTERN)) {
      const value = match[0];
      if (match.index === undefined || value.length === 0) continue;
      record(mapSpanToOrigin(match.index, match.index + value.length, origin), value);
    }
    if ((clean.includes("\n") || clean.includes("\r")) && regExpTest(JWT_START_ACROSS_LINES, clean)) {
      for (const keepsTokenStarts of regExpTest(JWT_BELOW_A_WORD, clean) ? [false, true] : [false]) {
        const { collapsed, origin: collapsedOrigin } = collapseLineBreaksForSecretScan(clean, keepsTokenStarts);
        for (const match of regExpMatchAll(collapsed, JWT_COMPACT_PATTERN)) {
          const value = match[0];
          if (match.index === undefined || value.length === 0) continue;
          // Below a line that ends with a letter, rows of other things begin with "eyJ" too, such as the cursors of a list.
          if (keepsTokenStarts && !isTokenHeader(value.slice(0, value.indexOf(".")))) continue;
          const cleanSpan = mapSpanToOrigin(match.index, match.index + value.length, collapsedOrigin);
          record(mapSpanToOrigin(cleanSpan.start, cleanSpan.end, origin), value);
        }
      }
    }
    return findings;
  }
};

// The patterns of the detectors below stand here and not where they are used: each evaluation of a literal builds a new
// pattern, and with it a new guarded copy (own-fields.ts). A scan runs on every text of every step.
const CARD_NUMBER =
  /(?:(?<![\d-])|(?<=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}-)(?=(?:3[47](?:[ -]?\d){13}|(?:4\d|5[1-5]|2[2-7]|35|6[0245])(?:[ -]?\d){14})(?![\dA-Za-z-])))(?<!(?=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}(?![0-9a-fA-F]))[0-9a-fA-F-]{0,35})(?:\d[ -]?){12,18}\d(?![\d-])/g;
const SPACES_AND_DASHES = /[ -]/g;
const NOT_A_DIGIT = /\D/g;
const PEM_PRIVATE_KEY = /-----BEGIN ([A-Z ]*)PRIVATE KEY-----(?:[\s\S]*?-----END \1PRIVATE KEY-----|[\s\S]*$)/g;

/**
 * Credit-card detector: digit runs (optionally space/dash separated) of 13-19 digits that pass
 * Luhn, which keeps ordinary long ids/order numbers from flagging. A run that starts inside a UUID is not a card; right after `<uuid>-`, only one with a card's length and first digits is.
 */
const creditCardDetector: GuardDetector = {
  id: "pii.credit-card",
  class: "pii",
  scan(text: string): readonly GuardFinding[] {
    const findings: GuardFinding[] = [];
    for (const match of regExpMatchAll(text, CARD_NUMBER)) {
      const raw = match[0];
      if (match.index === undefined) {
        continue;
      }
      const digits = regExpReplace(raw, SPACES_AND_DASHES, "");
      if (!luhnValid(digits)) {
        continue;
      }
      findings.push({
        detector: "pii.credit-card",
        class: "pii",
        span: { start: match.index, end: match.index + raw.length },
        redactedPreview: `${digits.slice(0, 4)}…(${digits.length} digits)`
      });
    }
    return findings;
  }
};

/**
 * PEM private-key detector: matches the whole armored block when the END marker is present,
 * otherwise from BEGIN to end-of-input, so redaction always covers the key material.
 */
const pemPrivateKeyDetector: GuardDetector = {
  id: "secret.pem-private-key",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const findings: GuardFinding[] = [];
    for (const match of regExpMatchAll(text, PEM_PRIVATE_KEY)) {
      if (match.index === undefined) {
        continue;
      }
      findings.push({
        detector: "secret.pem-private-key",
        class: "secret",
        span: { start: match.index, end: match.index + match[0].length },
        redactedPreview: `-----BEGIN ${match[1] ?? ""}PRIVATE KEY…(${match[0].length} chars)`
      });
    }
    return findings;
  }
};

/** Names whose value is a credential: `secret`, `token`, `password`, `api key`, `access key`, ... (not `max_tokens`). */
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credential|tokens?(?![a-z])|_tokens?)[A-Za-z0-9_.-]{0,128}`;
const ASSIGNED_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(${SECRET_NAME})((?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})`,
  "gi"
);
const PLACEHOLDER = /^(?:changeme|change[-_]me|example|your[-_.]|<|\$|process\.|env\.|null|none|true|false|string|undefined|xxxx|\*{4}|redacted)/i;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** A value that looks generated: a digit or symbol plus mixed classes and enough entropy; never a plain word or call. */
function looksLikeSecretValue(value: string, passwordName: boolean): boolean {
  const words = splitOnNameSeparators(value);
  if (isMemberAccess(value) || (words.length >= 3 && words.filter((w) => isShortWord(w)).length * 3 >= words.length * 2)) {
    return false; // member access (`cfg.accessKeyId`) or a hyphenated phrase (`Choose-a-strong-password`), not a generated value
  }
  if (isPlaceholder(value) || hasBracket(value) || isWordChain(value) || isBenignStructuredValue(value) || !hasDigit(value)) {
    return false;
  }
  const classes = [hasLower, hasUpper, hasDigit, hasSymbol].filter((has) => has(value)).length;
  if (value.length >= 20) {
    return shannonEntropy(value) >= 3.3 && classes >= 2;
  }
  if (value.length >= 12) {
    return shannonEntropy(value) >= 3.0 && classes >= 2;
  }
  return passwordName && classes >= 3 && shannonEntropy(value) >= 2.8;
}

/**
 * Unprefixed credentials: a high-entropy value assigned to a secret-like name (`aws_secret_access_key = ...`,
 * `"client_secret": "..."`, `GITLAB_TOKEN=...`, `password: ...`) in env, ini, YAML, JSON or key=value text.
 * Only the value is flagged; the name stays so the line still reads. Values must mix character classes,
 * include a digit and clear an entropy floor, so prose, placeholders, env references and type names pass.
 */
const assignedSecretDetector: GuardDetector = {
  id: "secret.assigned-value",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const findings: GuardFinding[] = [];
    for (const match of regExpMatchAll(text, ASSIGNED_VALUE)) {
      const [whole, name, separator, value] = match;
      if (match.index === undefined || name === undefined || separator === undefined || value === undefined) {
        continue;
      }
      if (endsWithIdentifierWord(name) && !endsWithSecretWord(name)) {
        continue; // a config identifier next to a secret-like word (`secretName`, `credential_path`), not the secret
      }
      if (text[match.index + whole.length] === "(") {
        continue; // a call such as `secret: base64FromString(credential)`
      }
      if (!looksLikeSecretValue(value, isPasswordName(name))) {
        continue;
      }
      const start = match.index + whole.length - value.length;
      findings.push({
        detector: "secret.assigned-value",
        class: "secret",
        span: { start, end: start + value.length },
        redactedPreview: `…(${value.length} chars)`
      });
    }
    return findings;
  }
};

/** An address with one word before its host. `ssh://` names an account there. */
const LONE_USERINFO = /\bhttps?:\/\/([^\s/:@"']{20,512}):?@([^\s"']+)/gi;
/** What a browser sends to Sentry: `https://<32 hex digits>@host/<number>`. It is public. */
const isPublicKey = (word: string, rest: string): boolean => isHex32(word) && isHostAndNumber(rest);

/** A token that stands alone in an address (`https://TOKEN@host/…`): `git clone` takes it like a user and a password. */
const loneTokenDetector: GuardDetector = {
  id: "secret.basic-auth-url",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const { clean, origin } = stripInvisibleForSecretScan(text);
    return regExpMatchAll(clean, LONE_USERINFO).flatMap((match): GuardFinding[] => {
      const [whole, word, rest] = match;
      if (word === undefined || rest === undefined || !looksLikeSecretValue(word, false) || isReadableName(word) || isPublicKey(word, rest)) return [];
      return [
        {
          detector: "secret.basic-auth-url",
          class: "secret",
          span: mapSpanToOrigin(match.index, match.index + whole.length, origin),
          redactedPreview: redactedPreviewOf(whole)
        }
      ];
    });
  }
};

/** `Authorization: Basic …`, also as `extraheader = AUTHORIZATION: basic …` in a git configuration and as a field in code. */
const AUTHORIZATION =
  /(?<![A-Za-z0-9_])authorization(?:\\?["'])?\s{0,8}[:=]\s{0,8}(?:\\?["'`])?(?:(basic|bearer|token|apikey|oauth|ssws|bot|key|negotiate)[ \t]{1,8})?(?!AWS4-)([A-Za-z0-9+/_.~-]{8,}={0,2})(?!\()/gi;

/** The value of a sign-in header. The name and the scheme stay, so the line still reads. */
const authorizationDetector: GuardDetector = {
  id: "secret.assigned-value",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    return regExpMatchAll(text, AUTHORIZATION).flatMap((match): GuardFinding[] => {
      const [whole, scheme, value] = match;
      if (value === undefined) return [];
      if (!(scheme?.toLowerCase() === "basic" ? isUserAndPassword(value) : looksLikeSecretValue(value, false))) return [];
      const end = match.index + whole.length;
      return [
        {
          detector: "secret.assigned-value",
          class: "secret",
          span: { start: end - value.length, end },
          redactedPreview: `…(${value.length} chars)`
        }
      ];
    });
  }
};

/** Whether this is `user:password` in base64, and no example such as `user:password`. The user can be the token. */
function isUserAndPassword(value: string): boolean {
  let plain: string;
  try {
    plain = atob(value);
  } catch {
    return false;
  }
  const colon = plain.indexOf(":");
  if (colon === -1 || !isPrintable(plain)) return false;
  return !isExamplePassword(plain.slice(colon + 1)) || looksLikeSecretValue(plain.slice(0, colon), false);
}

/** An AWS access key id (long-lived `AKIA`, temporary `ASIA`). */
const AWS_ACCESS_KEY_ID = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
/**
 * An AWS secret access key: exactly 40 characters of `[A-Za-z0-9/+=]`, not part of a longer run. Only the first character
 * is tested against its left neighbour, so a long run is read once.
 */
const AWS_SECRET_RUN = /(?<![A-Za-z0-9/+_-])[A-Za-z0-9/+][A-Za-z0-9/+=]{39}(?![A-Za-z0-9/+=_-])/g;
/**
 * A key name (`secret`, `secret_access_key`, `aws_secret_access_key`, `SecretAccessKey`, `secret access key`, any case), an
 * optional quote (a backslash may come before it, as in JSON inside a JSON string), a separator (`=`, `:` or white space, up to 16
 * characters each side) and an optional quote, then the run. The run does not start with `=`, so a 39-character value after `secret=` is
 * not read as a run that takes the separator.
 * Every quantifier is bounded, so the scan stays linear in the text.
 */
const AWS_SECRET_AFTER_NAME = /secret(?:[_ -]?access)?(?:[_ -]?key)?(?=\\?["'\s:=])(?:\\?["'])?\s{0,16}[:=]?\s{0,16}(?:\\?["'])?([A-Za-z0-9/+][A-Za-z0-9/+=]{39})(?![A-Za-z0-9/+=_-])/gi;
const AWS_SECRET_LENGTH = 40;

/**
 * AWS secret access keys. A 40-character run is flagged only with context, not alone (a bare run is also a sha1, a git
 * sha or base64 data): (1) after a key name on the same line or the line break after it, or (2) anywhere after an access
 * key id in the same text (the record rule, which counts a run on the line after the key id). A match is one token of
 * run characters, so a line break does not join two tokens, and a second pair after a space, a newline or a no-break space is
 * found on its own. The value is flagged and the name stays, as the assigned-value detector does.
 */
const awsSecretAccessKeyDetector: GuardDetector = {
  id: "secret.aws-secret-access-key",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const starts = new Set<number>();
    for (const match of regExpMatchAll(text, AWS_SECRET_AFTER_NAME)) {
      starts.add(match.index + match[0].length - AWS_SECRET_LENGTH);
    }
    const firstKeyId = regExpMatchAll(text, AWS_ACCESS_KEY_ID)[0];
    if (firstKeyId !== undefined) {
      const after = firstKeyId.index + firstKeyId[0].length;
      for (const match of regExpMatchAll(text, AWS_SECRET_RUN)) {
        if (match.index >= after) {
          starts.add(match.index);
        }
      }
    }
    return [...starts].sort((a, b) => a - b).map((start) => ({
      detector: "secret.aws-secret-access-key",
      class: "secret" as const,
      span: { start, end: start + AWS_SECRET_LENGTH },
      redactedPreview: `…(${AWS_SECRET_LENGTH} chars)`
    }));
  }
};

/**
 * Formatted international and national phone-number detector: catches spaced, dashed, dotted,
 * parenthesised, and `00`-prefixed international numbers (e.g. `+1 415 555 0134`, `+44 20 7946 0958`,
 * `0044 20 7946 0958`, `(415) 555-0134`, `415-555-0134`, `415.555.0134`) while avoiding dates,
 * IPv4 addresses, version strings, and short numeric ids via explicit structure and digit-count bounds.
 */
const INTERNATIONAL_FORMATTED_PHONE =
  /(?<![A-Za-z0-9_+-])(?:\+[1-9]|00[1-9])\d{0,3}(?:[ \t.-]*\(\d{1,5}\)(?:[ \t.-]?\d{1,5})?|[ \t.-]+\d{1,5}){1,6}(?![A-Za-z0-9_-])/g;
const NATIONAL_FORMATTED_PHONE =
  /(?<![A-Za-z0-9_.+-])(?:1[ \t.-])?(?:\(\d{3}\)[ \t.-]?\d{3}[ \t.-]\d{4}|\d{3}[ \t-]\d{3}[ \t-]\d{4}|[2-9]\d{2}\.[2-9]\d{2}\.\d{4})(?![A-Za-z0-9_-]|\.\d)/g;

const phoneNumberDetector: GuardDetector = {
  id: "pii.phone",
  class: "pii",
  scan(text: string): readonly GuardFinding[] {
    const findings: GuardFinding[] = [];
    const spans: GuardSpan[] = [];
    for (const match of regExpMatchAll(text, INTERNATIONAL_FORMATTED_PHONE)) {
      const raw = match[0];
      if (match.index === undefined || raw.length === 0) {
        continue;
      }
      const digits = regExpReplace(raw, NOT_A_DIGIT, "");
      const isDoubleZero = raw.startsWith("00");
      const effectiveDigits = isDoubleZero ? digits.length - 2 : digits.length;
      if (effectiveDigits < 8 || effectiveDigits > 15) {
        continue;
      }
      const span = { start: match.index, end: match.index + raw.length };
      spans.push(span);
      findings.push({
        detector: "pii.phone",
        class: "pii",
        span,
        redactedPreview: redactedPreviewOf(raw)
      });
    }
    for (const match of regExpMatchAll(text, NATIONAL_FORMATTED_PHONE)) {
      const raw = match[0];
      if (match.index === undefined || raw.length === 0) {
        continue;
      }
      const start = match.index;
      const end = start + raw.length;
      if (spans.some((existing) => start >= existing.start && end <= existing.end)) {
        continue;
      }
      findings.push({
        detector: "pii.phone",
        class: "pii",
        span: { start, end },
        redactedPreview: redactedPreviewOf(raw)
      });
    }
    return findings;
  }
};

/** The detectors above that know a key by its form alone. */
const KEY_DETECTORS: ReadonlySet<string> = new Set([
  "secret.aws-access-key-id", "secret.gcp-api-key", "secret.github-token", "secret.stripe-key", "secret.slack-token", "secret.anthropic-key",
  "secret.openai-key", "secret.groq-key", "secret.xai-key", "secret.huggingface-token", "secret.jwt"
]);

/** The keys in `text` that are known by their beginning (secret-key-starts.ts). Those with `sk-` have detectors with a name of their own. */
function keysByBeginning(text: string): readonly GuardSpan[] {
  const starts = new Set(regExpMatchAll(text, KEY_START).map(([start]) => start));
  if (starts.size === 0) return [];
  return KEY_STARTS.filter(({ start }) => starts.has(start) && !start.startsWith("sk-")).flatMap(({ pattern }) =>
    regExpMatchAll(text, new RegExp(pattern, "g")).map((match) => ({ start: match.index, end: match.index + match[0].length })));
}

/**
 * Keys that are known by their beginning, and any key that stands right behind a sign written with letters, such as a line break as
 * `\n` in a JSON text: read from there on, it stands at the beginning of a word, which every pattern here asks for.
 */
const knownKeyDetector: GuardDetector = {
  id: "secret.known-key",
  class: "secret",
  scan(text: string): readonly GuardFinding[] {
    const { clean, origin } = stripInvisibleForSecretScan(text);
    const spans = [...keysByBeginning(clean)];
    const signs = regExpMatchAll(clean, WRITTEN_SIGN);
    signs.forEach((sign, at) => {
      const next = signs[at + 1], from = sign.index + sign[0].length;
      const rest = clean.slice(from, next === undefined ? undefined : next.index + next[0].length);
      const named = SECRET_AND_PII_DETECTORS.filter(({ id }) => KEY_DETECTORS.has(id)).flatMap((detector) => detector.scan(rest));
      for (const span of [...keysByBeginning(rest), ...named.map((finding) => finding.span)]) {
        if (span !== undefined) spans.push({ start: from + span.start, end: from + span.end });
      }
    });
    return spans.map((span) => ({
      detector: "secret.known-key",
      class: "secret" as const,
      span: mapSpanToOrigin(span.start, span.end, origin),
      redactedPreview: redactedPreviewOf(clean.slice(span.start, span.end))
    }));
  }
};

/** No key or token is as long as this. */
const ENDLESS_WORD = 100_000;
const isInWord = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
  code === 0x2b || code === 0x2d || code === 0x2e || code === 0x2f || code === 0x3d || code === 0x5f || code === 0x7e;

/** The runs of the characters of keys and tokens that are longer than any key, and `text` with blanks in their places. */
function withoutEndlessWords(text: string): { readonly words: readonly GuardSpan[]; readonly rest: string } {
  const words: GuardSpan[] = [];
  const rest: string[] = [];
  let kept = 0;
  for (let i = 0; i < text.length; ) {
    const start = i;
    while (i < text.length && isInWord(text.charCodeAt(i))) i += 1;
    if (i - start > ENDLESS_WORD) {
      words.push({ start, end: i });
      rest.push(text.slice(kept, start), " ".repeat(i - start));
      kept = i;
    }
    i += 1;
  }
  return { words, rest: rest.join("") + text.slice(kept) };
}

/**
 * `detector` for texts with a word of many megabytes, such as the source map in a built file: the pattern engine gives up on
 * one that follows the beginning of a key (a RangeError). Such a word is masked whole then, and the rest is read without it.
 */
const readsEndlessWords = (detector: GuardDetector): GuardDetector => ({
  ...detector,
  scan(text) {
    try {
      return detector.scan(text);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      const { words, rest } = withoutEndlessWords(text);
      if (words.length === 0) throw error;
      const masked = words.map((span): GuardFinding => ({
        detector: detector.id,
        class: detector.class,
        span,
        redactedPreview: redactedPreviewOf(text.slice(span.start, span.end))
      }));
      return [...masked, ...detector.scan(rest)];
    }
  }
});

/**
 * The built-in secret/PII detector set. Ordered secrets-first so overlapping spans (e.g. a
 * basic-auth URL whose credentials also look like an email) are attributed to the secret class.
 */
export const SECRET_AND_PII_DETECTORS: readonly GuardDetector[] = [
  // AWS access key ids: AKIA (long-lived) / ASIA (temporary).
  regexDetector("secret.aws-access-key-id", "secret", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g),
  // The 40-character secret access key that goes with it (after a key id or a key name, not alone).
  awsSecretAccessKeyDetector,
  // Google API keys.
  regexDetector("secret.gcp-api-key", "secret", /\bAIza[0-9A-Za-z_-]{35}(?:\b|(?![A-Za-z0-9]))/g),
  // GitHub classic (ghp_/gho_/ghu_/ghs_/ghr_) and fine-grained (github_pat_) tokens.
  regexDetector("secret.github-token", "secret", /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g),
  // Stripe live and restricted API keys and webhook signing secrets.
  regexDetector("secret.stripe-key", "secret", /\b(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g),
  // Slack bot/app/legacy tokens.
  regexDetector("secret.slack-token", "secret", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g),
  // Anthropic keys (sk-ant-...), labelled apart from OpenAI's.
  regexDetector("secret.anthropic-key", "secret", /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g),
  // OpenAI-style keys (sk-..., incl. sk-proj-...). Conservative: prefers a false flag over a leak.
  regexDetector("secret.openai-key", "secret", /\bsk-(?!ant-[A-Za-z0-9_-]{16})[A-Za-z0-9_-]{20,}\b/g),
  // Other model and platform vendors' keys: Groq, xAI, Stripe live/restricted keys and Hugging Face tokens.
  regexDetector("secret.groq-key", "secret", /\bgsk_[A-Za-z0-9]{20,}\b/g),
  regexDetector("secret.xai-key", "secret", /\bxai-[A-Za-z0-9]{20,}\b/g),
  regexDetector("secret.huggingface-token", "secret", /\bhf_[A-Za-z0-9]{30,}\b/g),
  knownKeyDetector,
  pemPrivateKeyDetector,
  assignedSecretDetector,
  authorizationDetector,
  // JWTs: three base64url segments, the first starting with `eyJ` (base64 of `{"`), including line-wrapped or zero-width-padded forms.
  jwtDetector,
  // Credentials embedded in URLs: scheme://user:password@host...
  regexDetector("secret.basic-auth-url", "secret", /\b[a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@[^\s"']+/gi),
  loneTokenDetector,
  regexDetector("pii.email", "pii", /\b[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b)?/g, "@"), // a run without an address is read once
  // Compact E.164 phone numbers (+ country code, 8-15 digits total).
  regexDetector("pii.phone-e164", "pii", /\+[1-9]\d{7,14}\b/g),
  creditCardDetector,
  phoneNumberDetector
].map(readsEndlessWords);

/** Run every built-in secret/PII detector over one string. Pure; no network, no model. */
export function scanSecretsAndPii(text: string): readonly GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const detector of SECRET_AND_PII_DETECTORS) {
    findings.push(...detector.scan(text));
  }
  return findings;
}

/**
 * Replace every finding's span in `text` with `[REDACTED:<detector>]`. Overlapping spans are
 * merged (first detector wins the label) so nested matches - an email inside a basic-auth URL -
 * cannot resurrect any byte of the original value.
 */
export function redactFindings(text: string, findings: readonly GuardFinding[]): string {
  const spans: { span: GuardSpan; detector: string }[] = [];
  for (const finding of findings) {
    if (finding.span !== undefined && finding.span.end > finding.span.start) {
      spans.push({ span: finding.span, detector: finding.detector });
    }
  }
  if (spans.length === 0) {
    return text;
  }
  spans.sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
  const merged: { start: number; end: number; detector: string }[] = [];
  for (const { span, detector } of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ start: span.start, end: span.end, detector });
    }
  }
  let output = "";
  let cursor = 0;
  for (const region of merged) {
    output += text.slice(cursor, region.start);
    output += `[REDACTED:${region.detector}]`;
    cursor = region.end;
  }
  output += text.slice(cursor);
  return output;
}

/** `value.split(/[-_.]/)` with no RegExp: the parts between each `-`, `_` and `.`. */
function splitOnNameSeparators(value: string): string[] {
  const words: string[] = [];
  let start = 0;
  for (let at = 0; at < value.length; at += 1) {
    if (value[at] === "-" || value[at] === "_" || value[at] === ".") {
      words.push(value.slice(start, at));
      start = at + 1;
    }
  }
  words.push(value.slice(start));
  return words;
}

// Through the RegExp.prototype methods captured at load (no-proto-reads regexp-decision). Imported last so the
// cited lines above keep their numbers.
import { regExpMatchAll, regExpReplace, regExpTest, regExpTester } from "../internal/own-fields.js"; import { KEY_START, KEY_STARTS, WRITTEN_SIGN } from "./secret-key-starts.js";

// The per-value checks of the assigned-value detector, each built once through the methods captured at load. A copy per call
// made a 1 MB text of short assignments cost more than a second.
const isMemberAccess = regExpTester(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/);
const isShortWord = regExpTester(/^[a-z]{1,10}$/i);
const isPlaceholder = regExpTester(PLACEHOLDER);
const hasBracket = regExpTester(/[(){}]/);
const isWordChain = regExpTester(/^[a-z]+(?:[-_.][a-z]+)+$/i);
const hasLower = regExpTester(/[a-z]/);
const hasUpper = regExpTester(/[A-Z]/);
const hasDigit = regExpTester(/\d/);
const hasSymbol = regExpTester(/[^A-Za-z0-9]/);
const endsWithIdentifierWord = regExpTester(/(?:name|id|path|file|ref|arn|url|limit|count|budget|length|size|window|rate|cost|price|usage|quota|ttl|expiry|expires|version|type|format|mode|header|prefix|scope|label|hint|policy|status|state|error|message|date|time|timestamp|at|ms|seconds|minutes|hours|days)$/i);
const endsWithSecretWord = regExpTester(/(?:secret|token|key|password)$/i);
const isPasswordName = regExpTester(/passw|pwd/i);
const isIsoDateOrTimestamp = regExpTester(/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
const isVersionString = regExpTester(/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/);
const isFilePath = regExpTester(/^(?:\.{1,2}|~)?\/[A-Za-z0-9._/-]+\/[A-Za-z0-9._-]+$/);
const isHex32 = regExpTester(/^[0-9a-f]{32}$/i);
const isHostAndNumber = regExpTester(/^[^/]+\/(?:[\w-]+\/)*\d+\/?$/);
const isPrintable = regExpTester(/^[ -~\u0080-\u00ff]+$/);
const isExamplePassword = regExpTester(/^(?:|pass(?:word|wd)?|secret|open ?sesame|change-?me|example|test|token|123456?|<[^<>]*>|\$\w+|\$?\{\{?[^{}]*\}\}?|%\w+%|x+|\*+)$/i);
/** `contoso-engineering-2024`: words and short numbers. Azure puts the name of the firm before the host. */
const isReadableName = regExpTester(/^(?:[a-z]+|\d{1,4})(?:[-_.](?:[a-z]+|\d{1,4}))+$/i);
const isCredentialFreeUrl = regExpTester(/^https?:\/\/[^@\s]+$/i);

function isBenignStructuredValue(value: string): boolean {
  return isIsoDateOrTimestamp(value) || isVersionString(value) || isFilePath(value) || isCredentialFreeUrl(value);
}

/**
 * The names the assigned-value detector reads as naming a credential (its `SECRET_NAME`), for the ingest screen's
 * name anchor, so the anchor and the detector read the same names. Internal: the guards index does not export it.
 */
export const SECRET_NAME_SOURCE = SECRET_NAME;
