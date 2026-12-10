// Dotenv value quoting shared by `omega deploy env pull` (which writes a file) and --env-file (which reads one), so a
// pulled file reads back to the same values. A value is written bare when it holds only safe characters; in single
// quotes, taken literally, when it holds no ', carriage return or line feed; otherwise in double quotes with \\, \",
// \n, \r, \$ and \` escapes, so a POSIX shell sourcing the file expands nothing.

/** A value every reader takes as it is, without quotes. */
const BARE_VALUE = /^[A-Za-z0-9_@%+:,./-]+$/u;

/** The characters escaped inside double quotes, as they are written. */
const DOUBLE_QUOTED_SPECIAL = /[\\"$`\r\n]/gu;

/** The escapes read inside double quotes: a backslash and one of \ " n r $ `. */
const DOUBLE_QUOTED_ESCAPE = /\\([\\"nr$`])/gu;

/** `value` as it is written after `NAME=`. */
export function quoteEnvValue(value: string): string {
  if (BARE_VALUE.test(value)) return value;
  if (!/['\r\n]/u.test(value)) return `'${value}'`;
  return `"${value.replace(DOUBLE_QUOTED_SPECIAL, (char) => char === "\n" ? "\\n" : char === "\r" ? "\\r" : `\\${char}`)}"`;
}

/**
 * The value of one `NAME=value` line: single-quoted text literally, double-quoted text with exactly \\ \" \n \r \$ and
 * \` unescaped (any other backslash stays), and anything else as it is.
 */
export function unquoteEnvValue(value: string): string {
  if (value.length < 2) return value;
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(DOUBLE_QUOTED_ESCAPE, (_escape, char: string) => char === "n" ? "\n" : char === "r" ? "\r" : char);
  }
  return value;
}
