/**
 * What stands behind a secret's name in free text: a real value, or words that only say where the secret comes from, such
 * as `$MY_TOKEN` or `your-key-here`. And the places where a header or a command has a secret that the rules of
 * secret-redaction.ts do not see: a short value, a value after an option, the password of `curl -u`. Internal:
 * `redactSecretsInText` is the one caller, for every output that masks secrets in text.
 */
import { regExpExec, regExpMatchAll, regExpReplace, regExpTester } from "./own-fields.js";

const anyOf = (...patterns: readonly RegExp[]): ((value: string) => boolean) => {
  const tests = patterns.map((pattern) => regExpTester(pattern));
  return (value) => tests.some((test) => test(value));
};

/** A name as people write one: `NAME`, `name`, `accessToken`, `Token`, `my_token`. Letters in any mix, as a generated value has them, are none. */
const NAME = String.raw`(?:[A-Z][A-Z_]*|_?[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*(?:_[a-z]+)*)`;
const NAMES = String.raw`${NAME}(?:(?:\?\.|\.|::|->)${NAME})*`;

/** `$NAME`, `${NAME}`, `${NAME:-word}`, `$(command`, `%NAME%`, `%s`, `{name}` and `${{ secrets.NAME }}`. */
const isVariable = anyOf(
  new RegExp(String.raw`^\$(?:env:)?(?:${NAME}|[A-Z_][A-Z0-9_]*|[0-9@*#?!])?[\]}]*$`),
  /^\$\{(?:[A-Za-z_]\w*|[^}\d]*)\}?$/,
  /^\$(?:\([a-z./][\w./-]*(?:\)|$)|\{\{)/,
  /^%(?:[A-Z_]+%|[a-z]$)$/,
  new RegExp(String.raw`^\{\{?(?:${NAMES}\}\}?)?$`),
);
/** `<your key>`, `[token]`, `your-key-here`, `changeme`, `sk-...`, `****`, and the marks of this masking itself. */
const isPlaceholder = anyOf(
  /^<(?:[a-z][a-z _./|-]*|[A-Z][A-Z _./|-]*|[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*)>?$/,
  /^<[A-Za-z][^<>\d]{0,40}>$/,
  /^\[(?:[a-z][a-z _-]*|[A-Z][A-Z _-]*)\]?$/,
  /^\[redacted[^\]]*(?:\][^A-Za-z0-9]*)?$/i,
  /^your[-_.][A-Za-z._-]*$/i,
  /^change[-_]?(?:me|it)$/i,
  /^[A-Za-z_-]{0,12}(?:\.{3}|…)$/,
  /^[*xX•.…_-]{2,}$/,
  /^(?:\\[nrt])+$/,
);
/** What code or a guide has behind such a name: a type, a constant, the scheme of a header, an option, a look-up, an expression, or another name of the same secret. */
const isCode = anyOf(
  /^(?:string|str|number|boolean|bool|bytes|int|object|any|unknown|never|void|undefined|unset|null|nil|none|true|false|on|off|lambda|await|new|bearer|basic)(?:\[\]|\|[A-Za-z|]*)?$/i,
  /^-(?:[a-z]|-[a-z][a-z-]*)$/,
  new RegExp(String.raw`^(?=[A-Za-z_.]{4})${NAMES}[[(](?:[\w.$,?:]*[)\]][^\d]*)?$`),
  new RegExp(
    String.raw`^(?:(?:process|import\.meta|Deno)\.env|os\.environ|env|self|this|cfg|config|settings|options|opts|props|args|params|ctx|context|request|req|response|res|input|secrets|credentials|session|user|state|data|body)(?:\??\.${NAME})+$`,
  ),
  new RegExp(
    String.raw`^${NAME}(?:\??\.${NAME})*\??\.[a-z_]*(?:[Tt]oken|[Ss]ecret|[Pp]assword|[Kk]ey|TOKEN|SECRET|PASSWORD|KEY)$`,
  ),
  /^\((?:[a-z]+|\.[*+]\??\).*|[A-Za-z_,]*\)=>.*)$/,
  /^\[\^(?:[^\]]{1,4}\][*+]?\W*)?$/,
  /^(?:[A-Za-z]+_)*(?:passw(?:or)?d|passwd|pwd|secret|tokens?|api_?keys?|key|credentials?)$/i,
  /^[a-z]+(?:[A-Z][a-z]+)*(?:Password|Secret|Token|Key|Credentials?)$/,
);
/** A second assignment in the same word, `$A;password=b`: the word is not one stand-in. */
const isAssignment = regExpTester(/=(?![>=]|$)/);

/** `value` without the quote in front of it and the punctuation behind it. */
function bare(value: string): string {
  const start = value[0] === '"' || value[0] === "'" ? 1 : 0;
  let end = value.length;
  while (
    end > start &&
    (",;:)`\\".includes(value[end - 1]!) || (value[end - 1] === "." && value[end - 2] !== "."))
  )
    end -= 1;
  return value.slice(start, end);
}

/** Whether `value`, found behind a secret's name, stands for the secret and is not one. */
export function isStandIn(value: string): boolean {
  const word = bare(value);
  return (
    word === "" ||
    (word.length <= 200 &&
      !isAssignment(word) &&
      (isVariable(word) || isPlaceholder(word) || isCode(word)))
  );
}

const LAST_WORD = /\S+$/;
/** The mark of an earlier rule, or of the model's screen. */
const MARK = /^\[redacted[^\]]*\]/i;
/** What a sentence has behind a value written as code, "`token=x`, which": no part of the value. */
const AFTER_CODE = /^([^`]+)(`[^`\w]*(?:-[a-z]+)?)$/;

/**
 * The mask for one match of a rule that reads a name and then a value, without a space in the value: the value goes, but
 * a stand-in stays as it is.
 */
export function maskValue(match: string, mark: string): string {
  const start = regExpReplace(match, LAST_WORD, "").length || match.indexOf("=") + 1;
  const [, value, after] = regExpExec(AFTER_CODE, match.slice(start)) ?? [
    match,
    match.slice(start),
    "",
  ];
  // A mark that stands there stays, and what is stuck to it goes.
  const done = regExpExec(MARK, value!)?.[0] ?? "";
  return isStandIn(value!.slice(done.length))
    ? match
    : match.slice(0, start) + done + mark + after!;
}

const hasLetter = regExpTester(/[A-Za-z]/);
const hasDigit = regExpTester(/\d/);
const isNumber = regExpTester(/^[\d.]+$/);
const isPasswordName = regExpTester(/passw|pwd/i);
/** A version, a date, a path, an address, a number: never a secret by its form. */
const isPlainValue = anyOf(
  /^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/,
  /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-][\d:]+)?)?$/,
  /^(?:\.{1,2}|~)?\//,
  /^[a-z][a-z0-9+.-]*:\/\//i,
  /^0x[\da-f_]{1,12}$/i,
);
/** `sha256`, `uint256`, `my-token-1`, `86400s`: words with a number. Behind a password's name even this is one. */
const isNumberedWord = anyOf(
  /^\d+(?:ms|[smhdwkb]|[kmg]i?b)$/i,
  /^[A-Za-z]+\d{1,3}$/,
  /^[A-Za-z]+(?:[-_.:][A-Za-z]+)*(?:[-_.:]\d{1,4})?$/,
  /^[a-z]+(?:[-_.][a-z]+)+[-_.]?\d{1,4}$/i,
);
/** `process.env.S3_TOKEN`, `STORE_2.token`: a look-up, where it stands without quotes. */
const isMemberAccess = regExpTester(/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/);

function isShortSecret(name: string, value: string, isQuoted: boolean): boolean {
  if (!hasLetter(value) || !hasDigit(value) || isStandIn(value) || isPlainValue(value))
    return false;
  return (isQuoted || !isMemberAccess(value)) && (isPasswordName(name) || !isNumberedWord(value));
}

const endsInQuote = regExpTester(/["']$/);
/** What ends a command, or a line; also a line break as JSON writes it. In double quotes only `$(` begins another command. */
const COMMAND_END = /[;|&<>`\r\n]|\$\(|\\[nr]/g;
const VALUE_END = /[;|&<>]|\$\(|\\[nr]/;
const SUBSTITUTION = /\$\(/;
/** Where the value ends that stands behind `before`: a command that follows it without a space is no part of it. */
function valueEnd(before: string, value: string): number {
  const quote = before[before.length - 1];
  if (quote === "'") return value.length;
  return regExpExec(quote === '"' ? SUBSTITUTION : VALUE_END, value)?.index ?? value.length;
}
/** A name that ends in a word for a secret, `:` or `=`, and a whole value of six characters or more. */
const NAMED_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|(?:api|access|private|auth|secret)[_-]?key|token)\d?)((?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)([^\s"'\`\\,;()[\]{}<>&|]{6,})(?=["'\`\\\s,;)\]}<>&|]|$)`,
  "gi",
);
/** `--password X`, `--api-key X`: an option, a space and its value. */
const OPTION_VALUE =
  /(?<![\w-])(--?(?:[a-z]+[-_])*(?:passwords?|passwd|passphrase|(?:api|access|secret|auth)[-_]?key|secret|token)[ \t]+["']?)(?![-{~/]|[\w.-]+=[^=\s"'])([^\s"'`]{6,})/gi;
/** An authorization header, also without a scheme. */
const AUTHORIZATION =
  /(\bauthorization(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?(?:(?:Bearer|Basic|Token|ApiKey)[ \t]+)?)(?!AWS4-)([\w.~+/-]{8,}=*)/gi;
/** The key of an Azure connection string. */
const ACCOUNT_KEY = /(\bAccountKey=)([^\s"'`;&]+)/gi;
/** `-u name:password` and its long forms; only behind `curl` or `wget`, as `docker run -u 1000:1000` is something else. */
const USER_OPTION =
  /((?<=\s)(?:-[a-zA-Z]*u|--user|--proxy-user)(?:[ \t]+|=)?["']?)([^\s"'`:/]*):([^\s"'`]*)/g;
const isFetch = regExpTester(/^(?:[\s;|&(/])?(?:curl|wget)(?:\.exe)?\s/);
/** `sshpass -p X` and `mysql -pX`: programs that take a password right there. */
const PASSWORD_OPTION =
  /((?:\bsshpass[ \t]+-p[ \t]*|\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;|]{0,200}?[ \t]-p)["']?)([^\s"'`]+)/g;

/** Masks the secrets that stand where only a header or a program says that they are one, and the short ones behind a name. */
export function maskPlacedSecrets(text: string, mark: string): string {
  const isReal = (value: string): boolean =>
    hasDigit(value) && !isNumber(value) && !isStandIn(value);
  const masked = (out: string, pattern: RegExp, isSecret: (value: string) => boolean): string =>
    regExpReplace(out, pattern, (match, before: string, value: string) => {
      const end = valueEnd(before, value);
      return isSecret(value.slice(0, end)) ? before + mark + value.slice(end) : match;
    });
  let out = regExpReplace(
    text,
    NAMED_VALUE,
    (match, name: string, between: string, value: string) =>
      isShortSecret(name, value, endsInQuote(between)) ? name + between + mark : match,
  );
  out = masked(out, OPTION_VALUE, (value) => value.length >= 6 && isReal(value));
  out = masked(out, AUTHORIZATION, isReal);
  out = masked(out, ACCOUNT_KEY, (value) => !isStandIn(value));
  out = regExpReplace(
    out,
    USER_OPTION,
    (match, option: string, user: string, value: string, at: number, whole: string) => {
      const password = value.slice(0, valueEnd(option, value));
      // With no password the key stands as the name: `curl -u KEY:`.
      const isKey = password === "" && user.length >= 16 && isReal(user);
      if ((!isKey && isStandIn(password)) || !isFetching(whole, at)) return match;
      const name = isKey ? `${option}${mark}:` : `${option}${user}:${mark}`;
      return name + value.slice(password.length);
    },
  );
  return masked(out, PASSWORD_OPTION, (value) => !isStandIn(value));
}

/**
 * `text` as a person sees it who has to allow a command: masked piece by piece, so that no mask goes over the end of a
 * command, whatever stands around it. A character of a password, or a private key, can be read then; a hidden command would
 * be worse, and the path of a program can look like a line of a key. The cards of the chat do the same (shown-secrets.ts in
 * @omega/cli).
 */
export function maskByCommand(text: string, mask: (piece: string) => string): string {
  let shown = "";
  let from = 0;
  for (const { index } of regExpMatchAll(text, COMMAND_END)) {
    shown += mask(text.slice(from, index));
    from = index;
  }
  return shown + mask(text.slice(from));
}

/** Whether `curl` or `wget` stands in the command line up to `at`, over lines that end in a backslash, at most 1,000 characters back. */
function isFetching(text: string, at: number): boolean {
  const from = Math.max(0, at - 1_000);
  let start = at;
  do start = text.lastIndexOf("\n", start - 1);
  while (start > from && text[start - 1] === "\\");
  const command = text.slice(Math.max(from, start + 1), at);
  const name = Math.max(command.lastIndexOf("curl"), command.lastIndexOf("wget"));
  return name !== -1 && isFetch(command.slice(Math.max(0, name - 1), name + 10));
}

/** Addresses that name an account by habit: `ssh://git@host`, `postgres://omega@db/app`. Elsewhere a lone name can be a token. */
const hasAccount = regExpTester(
  /^(?:ssh|sftp|(?:git|svn|hg)\+ssh|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)$/i,
);
const isAccount = regExpTester(/^[a-z][a-z_-]{0,31}$/i);
/** Whether the `user:password` or `user` of an address tells no secret: an account, or a password that is a variable or a placeholder. */
export function isPlainUserinfo(scheme: string, userinfo: string): boolean {
  const colon = userinfo.indexOf(":");
  if (colon === -1)
    return (
      (hasAccount(scheme) && isAccount(userinfo)) ||
      userinfo === "git" ||
      isVariable(userinfo) ||
      isPlaceholder(userinfo)
    );
  const password = userinfo.slice(colon + 1);
  return isVariable(password) || isPlaceholder(password);
}
