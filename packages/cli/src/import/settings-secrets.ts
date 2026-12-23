/**
 * Which values in another tool's MCP settings are keys, used to name the servers whose keys are copied; and what may
 * be shown of a server. A key can stand anywhere in an address or an argument, so those are never shown whole.
 * Errs towards calling a value a key.
 */
const KEY_NAME =
  /(?:key|token|secret|passw|passphrase|auth|bearer|credential|cookie|signature)|(?:^|[_-])(?:pat|pwd|sig)$/i;
const KEY_VALUE =
  /^(?:bearer\s+)?(?:sk-|sk_|pk_|rk_|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AIza|AKIA|ya29\.|eyJ|ntn_|lin_api_|hf_|npm_|pat-)\S{6,}/i;
/** `${NAME}`, `${env:NAME}`, `{env:NAME}`. One with a default stays text, because the default can be a key. */
const REFERENCES = /\$\{(?:env:|input:)?[\w.-]*(?::-)?\}|\{env:[^}]*\}/gi;
const REFERENCE = /^(?:(?:bearer|basic|token)\s+)?(?:\$\w+|%\w+%)$/i;
const PLAIN_VALUE = /^(?:true|false|none|null|latest|\d{1,5}|v?\d+(?:\.\d+)+)$/i;
const FILE_PATH = /^(?:~|\.{0,2})?[\\/]|^[A-Za-z]:[\\/]/;
/** `NAME=value`, `Name: Bearer value` and `"name": "value"`, wherever they stand in a text. */
const ASSIGNED =
  /([\w.-]+)["']?\s*(?:=|:-?)\s*["']?(?:(?:bearer|basic|token)\s+)?(?=([^\s"',;&}]+))/gi;

/** True when `value`, stored under `name`, is (or carries) a key and not a reference to one. */
export function carriesKey(name: string, value: string): boolean {
  const text = value.trim().replace(REFERENCES, "$$X");
  if (text === "" || REFERENCE.test(text)) return false;
  if (KEY_VALUE.test(text)) return true;
  if (KEY_NAME.test(name)) return !PLAIN_VALUE.test(text) && !FILE_PATH.test(text);
  return keyInside(text);
}

function keyInside(value: string): boolean {
  const text = value
    .replace(/sha256:[\da-f]+/gi, "")
    .replace(/(:\/\/[^\s/?#@]*):\d{1,5}(?=[/?#\s]|$)/g, "$1"); // a digest and a port are no keys
  for (const [, name, held] of text.matchAll(ASSIGNED))
    if (KEY_NAME.test(name!) && carriesKey(name!, held!)) return true;
  // `https://user:password@host`, and `https://key@host`.
  for (const [, scheme, login] of text.matchAll(/([a-z][a-z0-9+.-]*):\/\/([^\s/@]+)@/gi)) {
    const colon = login!.indexOf(":");
    const secret = colon >= 0 ? login!.slice(colon + 1) : /^http/i.test(scheme!) ? login! : "";
    if (secret !== "" && !REFERENCE.test(secret)) return true;
  }
  // `https://host/s/key/mcp`: a shorter run is enough here, because it is all a person would paste.
  for (const [, rest] of text.matchAll(/https?:\/\/[^\s"'/?#]*([^\s"']*)/gi))
    if (rest!.split(/[/?#&=]/).some((part) => /^[\w-]{16,}$/.test(part) && mixed(part)))
      return true;
  return text
    .split(/[^\w+-]+/)
    .some((part) => KEY_VALUE.test(part) || (!FILE_PATH.test(text) && looksRandom(part)));
}

const mixed = (part: string): boolean => /\d/.test(part) && /[A-Za-z]/.test(part);
/** A long run without a separator: no path, address, sentence or list of names looks like it. */
const looksRandom = (part: string): boolean =>
  mixed(part) &&
  (part.length >= 32 || (part.length >= 20 && /[a-z]/.test(part) && /[A-Z]/.test(part)));

/** True when any setting of the server holds a key itself. */
export function serverCarriesKey(server: {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}): boolean {
  const args = server.args ?? [];
  const afterKeyFlag = (index: number): boolean => {
    const flag = args[index - 1] ?? "";
    return /^--?[\w.-]+$/.test(flag) && KEY_NAME.test(flag) && !args[index]!.startsWith("-");
  };
  return (
    [...Object.entries(server.env ?? {}), ...Object.entries(server.headers ?? {})].some(
      ([name, value]) => carriesKey(name, value),
    ) ||
    [server.command, server.url].some((text) => text !== undefined && carriesKey("", text)) ||
    args.some((arg, index) => carriesKey(afterKeyFlag(index) ? "key" : "", arg))
  );
}

/** Scheme, host and port of a server's address. The rest of it, or all of it when it cannot be read, is left out. */
export function shownAddress(url: string): string {
  const [, scheme, host] =
    /^([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#\\@]*@)?((?:[\w.-]|\[[\da-f:]+\]|\$\{(?:env:)?\w+\}|\{env:\w+\})+(?::\d+)?)(?=[/?#]|$)/i.exec(
      url.trim(),
    ) ?? [];
  return host === undefined || carriesKey("", host) ? "(address not shown)" : `${scheme!}${host}`;
}

/** The program a server runs, without the arguments that some settings write in the same line. */
export function shownCommand(command: string, isFile: (path: string) => boolean): string {
  const text = command.trim();
  const program = isFile(text) ? text : text.split(/\s+/)[0]!;
  return !FILE_PATH.test(program) && carriesKey("", program) ? "(command not shown)" : program;
}
