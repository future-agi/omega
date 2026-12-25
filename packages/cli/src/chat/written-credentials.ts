import { regExpReplace, regExpTest, splitLiteral } from "../own-fields.js";
import { hideCredentialValues, MORE_NAMES, type NamedValue } from "./credential-spans.js";
import { looksLikeSecretValue } from "./credential-value.js";

/**
 * Credential values that are written out in what a tool printed: a line of a settings file, a log line, a string in
 * code. Source code also names credentials all the time without holding one (`const token = getToken();`,
 * `password: string;`), and that stays as it was printed. A command that a person approves has a stricter rule
 * (sensitive-text-redaction.ts redactApprovalVisibleText).
 */

const WORD = `(?:${MORE_NAMES}|api[_-]?keys?|secret[_-]?key(?:s|[_-]?base)?|secrets?|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?key(?:s|[_-]?id)?|private[_-]?keys?|credentials?)`;
/** The name itself says what the value is: `dbPassword`, `token_2`, `secretValue`, and not `tokenizer` or `passwordField`. */
const NAMES_THE_VALUE = new RegExp(
  `${WORD}(?:[_-]?(?:value|string|confirm(?:ation)?|old|new|current|previous|raw|plain(?:text)?|prod(?:uction)?|staging|dev|live))?(?:[_-]?v?\\d+)?$`,
  "iu",
);
/** `DB_PASSWORD_PROD`: a variable of the environment, unless the name goes on to say something about the credential. */
const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]*$/u;
const ABOUT_A_CREDENTIAL =
  /_(?:TYPE|FILE|PATH|DIR|URL|URI|NAME|HEADER|PREFIX|COUNT|LIMIT|MAX|MIN|TTL|EXPIRY|LENGTH|SIZE|ENV|VAR|CMD|COMMAND)$/u;
const HOLDS_WORD = new RegExp(WORD, "iu");
/** Only these can be an ordinary word. A token or a key never is one. */
const PASSWORD_NAME = /pass|pwd/iu;
/** What stands in the place of a value in types, schemas, headers and help texts. */
const NOT_A_VALUE =
  /^(?:str(?:ing)?|text|char|varchar|bytes?|number|int(?:eger)?|bool(?:ean)?|any|unknown|never|void|object|array|list|map|none|null|nil|undefined|true|false|yes|no|on|off|required|optional|missing|invalid|incorrect|expired|hidden|masked|empty|unset|set|default|example|basic|bearer|digest|await|new|async|self|this|not|the|is|was|has|for|and|or|if|to|in|from|with)$/iu;
/** `$TOKEN`, `${{ secrets.X }}`, `{{ token }}`, `#{token}`, `%s`: filled in later. */
const FILLED_IN = /^(?:\$|%[sdv({]|#\{|\{\{)|\$\{|\{\{/u;
/** A word of 8 or more characters with a digit in it: no label has one. */
const HOLDS_A_KEY = /(?:^|\s)(?=\S*\d)\S{8,}/u;
const LETTERS = /^[A-Za-z_$-]+$/u;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
/** `config.password`, `this.token`, `found[1]!.trim`. */
const MEMBER = /^[A-Za-z_$][\w$]*(?:\[\w+\])*[?!]?(?:\.[A-Za-z_$][\w$]*(?:\[\w+\])*[?!]?)+$/u;
const STARTS_LIKE_A_VALUE = /^[A-Za-z0-9+/_~!@#%^&*-]/u;
/** After a value in code: a call, an index, a member, a type argument, or the end of a statement or an entry. */
const GOES_ON_AS_CODE = /^(?:[([<.!?]|\s*(?:[;,)\]}|]|\|\||&&|\?|=>))/u;
const STARTS_A_LINE = /^\s*(?:export\s+|set\s+|-\s+)?["']?$/iu;
const SHORTEST = 4;

function staysInOutput({
  name,
  value,
  isQuoted,
  isArgument,
  before,
  between,
  after,
}: NamedValue): boolean {
  if (looksLikeSecretValue(value)) return false;
  const isEnvironment = regExpTest(ENVIRONMENT_NAME, name);
  if (isEnvironment ? regExpTest(ABOUT_A_CREDENTIAL, name) : !regExpTest(NAMES_THE_VALUE, name))
    return true;
  if (value.length < SHORTEST || regExpTest(NOT_A_VALUE, value) || regExpTest(FILLED_IN, value))
    return true;
  const isPassword = regExpTest(PASSWORD_NAME, name);
  const isWord = regExpTest(LETTERS, value);
  if (isQuoted) {
    // A label, a message or a field name: "Enter your password", "Token expired", "new-password".
    if (/\s/u.test(value) && !regExpTest(HOLDS_A_KEY, value))
      return !isPassword || regExpTest(HOLDS_WORD, value);
    return isWord && (!isPassword || regExpTest(HOLDS_WORD, value));
  }
  if (!regExpTest(STARTS_LIKE_A_VALUE, value)) return true;
  // The whole line is one setting: `password=...`, `DB_PASSWORD: ...`.
  const isSetting = !isArgument && regExpTest(STARTS_A_LINE, before) && after.trim() === "";
  if (isEnvironment && !between.includes(" =") && !after.startsWith("("))
    return isWord && !isPassword && !isSetting;
  if (regExpTest(MEMBER, value)) return true;
  if (regExpTest(GOES_ON_AS_CODE, after) && regExpTest(IDENTIFIER, value))
    return after.startsWith("(") || isWord || regExpTest(HOLDS_WORD, value);
  if (isWord)
    return !isPassword || !(isSetting || between === "=") || regExpTest(HOLDS_WORD, value);
  return !regExpTest(/\d/u, value) && !isPassword;
}

const BEARER = /\b(Bearer[^\S\r\n]+)([A-Za-z0-9._~+/-]+=*)/giu;
const BASIC = /\b(Basic[^\S\r\n]+)([A-Za-z0-9+/]{6,}={0,2})/giu;

/** `text` with the credential values hidden that are written out in it, and URL passwords. */
export function hideWrittenCredentials(text: string): string {
  const bearer = regExpReplace(text, BEARER, (match: string, lead: string, value: string) =>
    looksLikeSecretValue(value) ||
    (value.length >= 8 && regExpTest(/\d/u, value) && !regExpTest(HOLDS_WORD, value))
      ? `${lead}[redacted]`
      : match,
  );
  const basic = regExpReplace(bearer, BASIC, (match: string, lead: string, value: string) =>
    /^[\x20-\x7e]+:[\x20-\x7e]*$/u.test(Buffer.from(value, "base64").toString("latin1"))
      ? `${lead}[redacted]`
      : match,
  );
  // Line by line: a quote in an earlier line says nothing about this one.
  return splitLiteral(basic, "\n")
    .map((line) =>
      regExpTest(HOLDS_WORD, line) || line.includes("://")
        ? hideCredentialValues(line, process.platform, staysInOutput)
        : line,
    )
    .join("\n");
}
