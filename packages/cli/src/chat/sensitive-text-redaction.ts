import { regExpReplace } from "../own-fields.js";
import { credentialAssignmentIsProse } from "./credential-assignment-context.js";
import { hideCredentialValues } from "./credential-spans.js";
import { hideWrittenCredentials } from "./written-credentials.js";
import { credentialValueMustBeHidden, looksLikeSecretValue } from "./credential-value.js";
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
  {
    // OpenAI/Anthropic, GitHub, Slack, AWS access-key, Google API/OAuth prefixes.
    name: "known-key-prefix",
    pattern:
      /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]+)(?![A-Za-z0-9])/g,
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
  { name: "home-path-unix", pattern: /(?:\/Users\/|\/home\/)[^/\s:"']+/g, replace: "~" },
  { name: "home-path-windows", pattern: /[A-Za-z]:\\Users\\[^\\/\s:"']+/g, replace: "~" },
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

function applyRedactionRules(text: string, rules: readonly RedactionRule[]): string {
  let out = text;
  for (const rule of rules) {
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
              if (!credentialValueMustBeHidden(value)) return match;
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
  return applyRedactionRules(text, REDACTION_RULES);
}

const URL_USERINFO_REDACT_RE = /\b([a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*):\/\/[^\s/@:]+:[^\s/@]+@/gi;
const SENSITIVE_LOCAL_PATH_REDACT_RE =
  /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.?(?:aws|config|credentials)|\.omega\/[^\s:]+|\.config\/[^\s:]+|\.ssh\/[^\s:]+)/g;
/** The same places after a drive letter or with a backslash, also doubled as in JSON. */
const SENSITIVE_WINDOWS_PATH_REDACT_RE =
  /(?:~(?=\\|\/AppData\/|\/[^\s:"'\\/]+\\(?![nrt"]))|(?<![a-z\d])[a-z]:(?:~|[\\/]{1,2}Users[\\/]{1,2}[^\\/\s]+))[\\/]{1,2}(?:AppData[\\/]{1,2}Roaming[\\/]{1,2}(?:gcloud|GitHub CLI)|\.(?:omega|config|ssh|aws)|config|credentials)(?:[\\/][^\s:"']*|(?![\w.-]))/gi;

/** Non-approval screen redaction: credentials, home paths, URL userinfo, and sensitive local paths. */
export function redactVisibleCredentialAndPathText(value: string): string {
  return regExpReplace(
    regExpReplace(
      regExpReplace(redactSensitiveText(value), URL_USERINFO_REDACT_RE, "$1://[redacted]@"),
      SENSITIVE_LOCAL_PATH_REDACT_RE,
      "[redacted-local-path]",
    ),
    SENSITIVE_WINDOWS_PATH_REDACT_RE,
    "[redacted-local-path]",
  );
}

const TOKEN_SHAPE_RULES = CREDENTIAL_REDACTION_RULES.filter(
  (rule) => rule.valueGated !== true && rule.name !== "bearer-token",
);
/** In text that a person approves only a value on the same line belongs to the word, which stays as it is written. */
const APPROVAL_BEARER_RE = /\b(Bearer[^\S\r\n]+)([A-Za-z0-9._~+/-]+=*)/gi;

function hideBearerValues(text: string): string {
  return regExpReplace(text, APPROVAL_BEARER_RE, (match: string, lead: string, value: string) =>
    credentialValueMustBeHidden(value) ? `${lead}[redacted]` : match,
  );
}

/**
 * Approval-card redaction: mask credential values and URL userinfo only, never target/home paths. A masked value ends
 * where the shell ends the word (credential-spans.ts), so the card shows every command.
 */
export function redactApprovalVisibleText(value: string): string {
  return hideCredentialValues(applyRedactionRules(hideBearerValues(value), TOKEN_SHAPE_RULES));
}

/** The path rules of the screen, where a path ends at the latest where the shell ends the word. */
const COMMAND_PATH_RULES: readonly RedactionRule[] = [
  { name: "home-path-unix", pattern: /(?:\/Users\/|\/home\/)[^/\s:"';&|()<>`$]+/g, replace: "~" },
  {
    name: "home-path-windows",
    pattern: /[A-Za-z]:\\Users\\[^\\/\s:"';&|()<>`$]+/g,
    replace: "~",
  },
  {
    name: "sensitive-local-path",
    pattern:
      /~\/(?:\.?(?:aws|config|credentials)|(?:\.omega|\.config|\.ssh)\/[^\s:"';&|()<>`$]+)/g,
    replace: "[redacted-local-path]",
  },
];

/** Tool lines: what the approval card hides, and home and sensitive local paths. Every command stays readable. */
export function redactToolLineText(value: string): string {
  return applyRedactionRules(redactApprovalVisibleText(value), COMMAND_PATH_RULES);
}

/** What a tool printed: key shapes, URL passwords and written-out credential values. Code that only names one stays. */
export function redactToolOutputText(value: string): string {
  return hideWrittenCredentials(applyRedactionRules(value, TOKEN_SHAPE_RULES));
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
