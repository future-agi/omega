/**
 * What a message can hold that nobody wants on a screen that others see. The name of a chat stands in the window's title and at the start
 * of the next chat without anybody asking for it, so it is made without these: mail addresses, phone, card and account numbers, and what
 * is said as a password, a PIN or a code. Secrets that are known by their shape are left out before (`redactSensitiveText`).
 */
const MAIL =
  /(?:(?<![^\s<("'`,;])|(?<=mailto:))[^\s@<>()"'`,;:]+@[^\s@<>()"'`,;:]+\.[\p{L}\d-]{2,}/gu;
const ACCOUNT =
  /(?<![\p{L}\d])[A-Z]{2}\d{2}(?:[ -]?[A-Z\d]{4}){2,7}(?:[ -]?[A-Z\d]{1,3})?(?![\p{L}\d])/giu;
/** Eight digits or more that belong together, with the usual signs between them. */
const NUMBER = /(?<![\p{L}\d.])\+?\(?\d(?:[ ().\-/]{0,2}\d){7,}(?![\p{L}\d])/gu;
/** A day is no phone number, and neither is a day with its time. */
const DAY = /^(?:\d{4}([-/.])\d{1,2}\1\d{1,2}|\d{1,2}([-/.])\d{1,2}\2\d{4})(?:[ T]\d{1,2})?$/u;
/** The address of a computer, or a long version. */
const PARTS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\d{1,2}\.\d{1,2}(?:\.\d{1,5}){2})$/u;

const WORDS =
  "pass(?:word|wort|phrase|code|key)|pwd|pw|pass|pin|otp|secret|token|(?:api|access|private|licen[sc]e)[ -]?key|contraseña|clave|senha|mot de passe|密码|密碼|パスワード|暗証番号";
/** Behind "password is", "PIN:", "Passwort ist" all goes, to the end of the sentence: a point inside a password ends none. */
const SAID = new RegExp(
  `(?<![\\p{L}\\d_])((?:${WORDS})s?)(?:(?:\\s+(?:is|are|was|ist|lautet|es|é|est|to|for\\s+\\S+\\s+is)(?=[\\s:=])\\s*[:=]?|\\s*[:=]|\\s*(?:是|は))\\s*)(?:(?![.!?](?:\\s|$)|[。！？\\n]).)*`,
  "giu",
);
/** Said without a verb, "password hunter2": the next word goes when it holds a digit or a sign. "Fix the password field" and "pass 2 arguments" stay. */
const NEXT = new RegExp(
  `(?<![\\p{L}\\d_])((?:${WORDS})s?(?:['’]s)?)\\s+(?=[^\\s]*[^\\p{L}\\s'’.,;:!?-])\\S{4,}`,
  "giu",
);
/** A code or a PIN is a number of four digits or more; "error code 404" is none. */
const CODE = /(?<![\p{L}\d_])(code|kod|código)\s+(?:is\s+)?\d(?:[ -]?\d){3,}(?![\p{L}\d])/giu;
/** "login anna:hunter2" */
const PAIR = /(?<![\p{L}\d_])((?:login|user|credentials)\s+)[^\s:/@]+:[^\s/]\S*/giu;
/** "log in as anna / hunter2": what stands behind the name goes when it holds a digit. "Log in as admin/editor" stays. */
const NAMED =
  /(?<![\p{L}\d_])((?:log|sign)[ -]?in\s+(?:as|with)\s+[^\s/|,:]+)\s*[/|,:]\s*(?=[^\s\d]*\d)\S{4,}/giu;

const digits = (text: string): number => text.replace(/\D/gu, "").length;

export function withoutPrivateWords(line: string): string {
  return line
    .replace(SAID, "$1 ")
    .replace(NEXT, "$1 ")
    .replace(CODE, "$1 ")
    .replace(PAIR, "$1 ")
    .replace(NAMED, "$1 ")
    .replace(MAIL, " ")
    .replace(ACCOUNT, (account) => (digits(account) >= 10 ? " " : account))
    .replace(NUMBER, (number) =>
      DAY.test(number.trim()) || PARTS.test(number.trim()) ? number : " ",
    )
    .replace(/\s+/gu, " ")
    .trim();
}
