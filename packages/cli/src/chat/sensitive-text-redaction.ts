import { regExpReplace, regExpTest } from "../own-fields.js";
import { credentialAssignmentIsProse } from "./credential-assignment-context.js";
import { credentialValueMustBeHidden, looksLikeSecretValue } from "./credential-value.js";
import { ANY_KEY, KEY_STARTS, NAMED_KEYS } from "../secret-key-starts.js";
import { withoutAddressPasswords } from "./address-password.js";
import { countAddedRedactionSpans } from "./terminal-text-sanitizer.js";

interface RedactionRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replace: string;
  /** When set, a match is kept verbatim unless the VALUE itself must be hidden. */
  readonly valueGated?: boolean;
}

const CREDENTIAL_REDACTION_RULES: readonly RedactionRule[] = [
  {
    name: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    replace: "Bearer [redacted]",
  },
  {
    name: "jwt",
    pattern: /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: "[redacted-jwt]",
  },
  // Every whole key that Omega knows, before the shorter forms below could take a piece of it.
  { name: "known-key", pattern: new RegExp(ANY_KEY, "g"), replace: "[redacted-key]" },
  {
    // OpenAI (incl. dashed sk-proj-/sk-svcacct-/sk-admin-), OpenRouter sk-or-v1-, Anthropic, GitHub, Slack,
    // AWS access-key, Google API/OAuth, Groq, xAI, Hugging Face, Stripe and webhook-secret prefixes.
    // The key may follow a JSON escape (`\nsk-…`, `\u0022sk-…`) or percent-encoding (`%3Dsk-…`), where
    // `\b` would not fire; a preceding letter or digit otherwise still blocks (`task-…` is not a key).
    name: "known-key-prefix",
    pattern:
      /(?:(?<![A-Za-z0-9])|(?<=\\[nrtbf])|(?<=\\u[0-9A-Fa-f]{4})|(?<=%[0-9A-Fa-f]{2}))(?:sk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9][A-Za-z0-9_-]{15,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.(?:[a-z]\.)?[0-9A-Za-z_-]+|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{30,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})(?![A-Za-z0-9])/g,
    replace: "[redacted-key]",
  },
  {
    // `token=…`, `api_key: "…"`, `"client_secret":"…"`, `PASSWORD=…` — redact the VALUE, keep the key.
    // M10K-011 — exclude backtick `` so inline Markdown code fences are never eaten.
    name: "credential-assignment",
    valueGated: true,
    pattern:
      /(?=\w)(?<!\w-*)(?=[\w-]*?(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential))([\w-]*)["']?[^\S\r\n]*[:=][^\S\r\n]*["']?[^\s"'`,}{]+/gi,
    replace: "$1=[redacted]",
  },
  {
    // The same assignment after a tool result or argv has been JSON-stringified.
    name: "escaped-credential-assignment",
    valueGated: true,
    pattern:
      /(?=\w)(?<!\w-*)(?=[\w-]*?(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential))([\w-]*)\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?[^\s\\"'`,}{]+/gi,
    replace: "$1=[redacted]",
  },
  {
    // Command receipts frequently preserve argv (--api-key VALUE) instead of key/value syntax.
    name: "credential-argument",
    valueGated: true,
    pattern:
      /(?<![\w-])(?=--?[\w-]*?(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential))(--?[\w-]*[^\S\r\n]+)[^\s]+/gi,
    replace: "$1[redacted]",
  },
];

const HOME_PATH_REDACTION_RULES: readonly RedactionRule[] = [
  {
    // `/Users/<name>` and `/home/<name>` name a user wherever they sit (`/usr/home/…`, `/export/home/…`,
    // `/mnt/c/Users/…`). Only a `/home/` whose whole next segment, up to whitespace, `:`, a quote or the end, is
    // a file Omega writes there (`config.json`, `local-diagnostics.key`) is a folder, e.g. a custom OMEGA_HOME.
    name: "home-path-unix",
    pattern: /(?:\/Users\/|\/home\/(?!(?:config\.json|local-diagnostics\.key)(?![^\s:"'])))[^/\s:"']+/g,
    replace: "~",
  },
  // One or more backslashes, so a JSON-escaped path (`C:\\Users\\<name>`) is caught too.
  { name: "home-path-windows", pattern: /[A-Za-z]:\\+Users\\+[^\\/\s:"']+/g, replace: "~" },
];

/**
 * Ordered free-text redaction rules shared by local diagnostics and feedback exports.
 * Kept in a zero-side-effect leaf module (no config/disk/runtime imports) so lightweight guards load cleanly.
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  ...CREDENTIAL_REDACTION_RULES,
  ...HOME_PATH_REDACTION_RULES,
];

/** The human-readable names of the redaction rules (for the export's redaction receipt). */
export const REDACTION_RULE_NAMES: readonly string[] = REDACTION_RULES.map((rule) => rule.name);

const SEPARATED_ASSIGNMENT_PREFIX_RE = /^\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?/u;

function applyRedactionRules(text: string, rules: readonly RedactionRule[], isStandIn?: (value: string) => boolean): string {
  let out = text;
  for (const rule of rules) {
    if (rule.name === "known-key" && !hasKnownKeyString(out)) continue;
    out =
      rule.valueGated !== true
        ? regExpReplace(out, rule.pattern, rule.replace)
        : regExpReplace(
            out,
            rule.pattern,
            (match: string, key: string, offset: number, whole: string) => {
              const separatorAndValue = match.slice(match.indexOf(key) + key.length);
              // OCI/Docker image refs precede the repo segment with `/` and attach a tag/digest with `:`.
              if (offset > 0 && whole[offset - 1] === "/" && separatorAndValue.startsWith(":"))
                return match;
              const value = regExpReplace(separatorAndValue, SEPARATED_ASSIGNMENT_PREFIX_RE, "");
              if (!credentialValueMustBeHidden(value) || isStandIn?.(value) === true) return match;
              const prose = credentialAssignmentIsProse({
                before: whole.slice(0, offset),
                separatorAndValue,
                after: whole.slice(offset + match.length),
              });
              if (prose && !looksLikeSecretValue(value)) return match;
              const placeholder = rule.replace.indexOf("$1");
              return placeholder >= 0
                ? `${rule.replace.slice(0, placeholder)}${key}${rule.replace.slice(placeholder + 2)}`
                : rule.replace;
            },
          );
  }
  return out;
}

/**
 * Strip credentials and home-path usernames from one free-text field. Deterministic and pure — the
 * one place redaction is defined for the ledger recorder and feedback-pack export.
 */
export function redactSensitiveText(text: string): string {
  return withoutAddressPasswords(applyRedactionRules(text, REDACTION_RULES));
}

const URL_USERINFO_REDACT_RE = /\b([a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*):\/\/[^\s/@:]*:[^\s/@]+@/gi;
/** `~/.omega/kept/` holds the person's own files (kept-files.ts): they have to read where. */
const SENSITIVE_LOCAL_PATH_REDACT_RE =
  /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.?(?:aws|config|credentials)|\.omega\/(?!kept\/)[^\s:]+|\.config\/[^\s:]+|\.ssh\/[^\s:]+)/g;

/** What stands in place of a path such as `~/.ssh/id_rsa`. */
export const HIDDEN_PATH = "[redacted-local-path]";

/** For what leaves the screen: credentials, home paths, URL userinfo, and sensitive local paths. A value that `isStandIn` accepts stays. */
export function redactVisibleCredentialAndPathText(value: string, isStandIn?: (value: string) => boolean): string {
  return regExpReplace(
    withoutUserinfo(applyRedactionRules(value, REDACTION_RULES, isStandIn), isStandIn),
    SENSITIVE_LOCAL_PATH_REDACT_RE,
    HIDDEN_PATH,
  );
}

/** Redaction for the screen and its cards: mask credential values and URL userinfo only, never target/home paths. A value that `isStandIn` accepts stays. */
export function redactApprovalVisibleText(value: string, isStandIn?: (value: string) => boolean): string {
  return withoutUserinfo(applyRedactionRules(value, CREDENTIAL_REDACTION_RULES, isStandIn), isStandIn);
}

/** The user and password of an address, unless the password only stands for one: `://$USER:$PASS@`. */
function withoutUserinfo(text: string, isStandIn?: (value: string) => boolean): string {
  return regExpReplace(text, URL_USERINFO_REDACT_RE, (match: string, scheme: string) =>
    isStandIn?.(match.slice(match.indexOf(":", scheme.length + 3) + 1, -1)) === true ? match : `${scheme}://[redacted]@`,
  );
}

/** Redact `value` for approval-card display and return how many spans were newly masked. */
export function redactApprovalTextWithCount(value: string): {
  readonly text: string;
  readonly maskedSpans: number;
} {
  const text = redactApprovalVisibleText(value);
  const counted = countAddedRedactionSpans(value, text);
  return { text, maskedSpans: text !== value && counted === 0 ? 1 : counted };
}

const SHORT_AMBIGUOUS_STARTS = new Set(["k_live_", "gh", "pat", "re_", "shp", "dapi", "fc-", "m0-", "sk_", "sk-", "dp."]);
const KEY_LITERAL_STRINGS: readonly string[] = [...new Set([
  ...[...KEY_STARTS, ...NAMED_KEYS].flatMap(({ start }) =>
    start === "k_live_" ? ["sk_live_", "rk_live_"] : start === "gh" ? ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] : SHORT_AMBIGUOUS_STARTS.has(start) ? [] : [start]
  ),
  "shpat_", "shpca_", "shppa_", "shpss_", "shpua_", "dp.pt.", "dp.ct.", "dp.sa.", "dp.scim.", "dp.audit.", "dp.st.", "eyJ"
])];
const HAS_LONG_KEY_RUN = /[A-Za-z0-9_-]{18}|eyJ[A-Za-z0-9_-]{8}\.|(?:ABSK|fm1a_|fm1r_|fm2_|ops_eyJ|sntrys_eyJ|glc_eyJ|bedrock-api-key-)/;
const HAS_SHORT_KEY_HINT = /(?:^|[^A-Za-z0-9_])(?:re_[A-Za-z0-9]{8}_[A-Za-z0-9]{24}|fc-[0-9a-f]{32}|m0-[A-Za-z0-9]{40}|dapi[0-9a-f]{32}|sk_[0-9a-f]{48}|dp\.(?:pt|ct|sa|scim|audit|st)\.|sk-[A-Za-z0-9][A-Za-z0-9_-]{16})|sk-[A-Za-z0-9]{32}|pat[A-Za-z0-9]{14}\./;
function hasKnownKeyString(text: string): boolean {
  if (!regExpTest(HAS_LONG_KEY_RUN, text)) return false;
  for (const start of KEY_LITERAL_STRINGS) {
    if (text.includes(start)) return true;
  }
  return (text.includes("re_") || text.includes("fc-") || text.includes("m0-") || text.includes("dapi") || text.includes("sk_") || text.includes("sk-") || text.includes("dp.") || text.includes("pat")) && regExpTest(HAS_SHORT_KEY_HINT, text);
}
