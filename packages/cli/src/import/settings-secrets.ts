/**
 * Which values in another tool's MCP settings are keys, used to name the servers whose keys are copied; and what may
 * be shown of a server. A key can stand anywhere in an address or an argument, so those are never shown whole.
 * Errs towards calling a value a key.
 */
const KEY_NAME =
  /(?:key|token|secret|passw|passphrase|auth|bearer|credential|cookie|signature)|pass$|(?:^|[_-])(?:pat|pwd|sig)$/i;
const KEY_VALUE =
  /^(?:bearer\s+)?(?:sk-|sk_|pk_|rk_|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AIza|AKIA|ASIA(?=[0-9A-Z]{16})|ya29\.|eyJ|ntn_|lin_api_|hf_|npm_|pat-)\S{6,}/i;
/** `${NAME}`, `${env:NAME}`, `${config:NAME}`, `{env:NAME}`. One with a default stays text, because the default can be a key. */
const REFERENCES = /\$\{(?:env:|input:|config:)?[\w.-]*(?::-)?\}|\{env:[^}]*\}/gi;
const REFERENCE = /^(?:(?:bearer|basic|token)\s+)?\$X$/i;
/** `$NAME` inside a longer text, a line for a shell for example. A whole value `$NAME` is text: it can be a password. */
const SHELL_REFERENCE = /^(?:(?:bearer|basic|token)\s+)?(?:\$\w+|%\w+%)$/i;
/** A longer text is taken for a key without a look inside, which would take seconds. */
const LONGEST_TEXT = 4_000;
const PLAIN_VALUE = /^(?:true|false|none|null|latest|\d{1,5}|v?\d+(?:\.\d+)+)$/i;
const FILE_PATH = /^(?:~|\.{0,2})?[\\/]|^[A-Za-z]:[\\/]/;
/** `NAME=value`, `Name: Bearer value` and `"name": "value"`, wherever they stand in a text. */
const ASSIGNED =
  /([\w.-]+)["']?\s*(?:=|:-?)\s*["']?(?:(?:bearer|basic|token)\s+)?(?=([^\s"',;&}]+))/gi;

/** True when `value` is nothing but a reference to a setting or a variable, such as `${config:NAME}` or `Bearer ${NAME}`. */
export const isReference = (value: string): boolean =>
  value.length <= LONGEST_TEXT &&
  /[{]/.test(value) &&
  REFERENCE.test(value.trim().replace(REFERENCES, "$$X"));
/** True when `value`, stored under `name`, is (or carries) a key and not a reference to one. */
export function carriesKey(name: string, value: string): boolean {
  if (value.length > LONGEST_TEXT) return true;
  // Text right behind a reference is not part of its name, and may be a key.
  const text = value
    .trim()
    .replace(REFERENCES, (reference, at: number, whole: string) =>
      /^\w/.test(whole.slice(at + reference.length, at + reference.length + 1)) ? "$X|" : "$X",
    );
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
    if (KEY_NAME.test(name!) && !SHELL_REFERENCE.test(held!) && carriesKey(name!, held!))
      return true;
  // `https://user:password@host`, and `https://key@host`.
  for (const [, scheme, login] of text.matchAll(/([a-z][a-z0-9+.-]*):\/\/([^\s/@]+)@/gi)) {
    const colon = login!.indexOf(":");
    const secret = colon >= 0 ? login!.slice(colon + 1) : /^http/i.test(scheme!) ? login! : "";
    if (secret !== "" && !SHELL_REFERENCE.test(secret)) return true;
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
  return (
    [...Object.entries(server.env ?? {}), ...Object.entries(server.headers ?? {})].some(
      ([name, value]) => carriesKey(name, value),
    ) ||
    [server.command, server.url].some((text) => text !== undefined && carriesKey("", text)) ||
    args.some((_arg, index) => argumentCarriesKey(args, index))
  );
}

function argumentCarriesKey(args: readonly string[], index: number): boolean {
  const [flag, arg] = [args[index - 1] ?? "", args[index]!];
  const afterKeyFlag = /^--?[\w.-]+$/.test(flag) && KEY_NAME.test(flag) && !arg.startsWith("-");
  return carriesKey(afterKeyFlag ? "key" : "", arg);
}

/** What stands in place of a key. `omega mcp get` shows env and header values the same way. */
export const REDACTED_VALUE = "[redacted]";

/** A server as `omega mcp list`, `get`, `test` and `omega plugins inspect` show it: the same fields, with each argument or address that holds a key hidden. */
export function shownServer(server: {
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
}): { command?: string; args?: string[]; url?: string } {
  const { command, args, url } = server;
  return {
    ...(command !== undefined
      ? { command: carriesKey("", command) ? shownCommand(command, () => false) : command }
      : {}),
    ...(args !== undefined
      ? {
          args: args.map((arg, index) =>
            argumentCarriesKey(args, index) ? shownArgument(arg) : arg,
          ),
        }
      : {}),
    ...(url !== undefined
      ? {
          url:
            carriesKey("", url) || keyInPath(url) ? `${shownAddress(url)}/${REDACTED_VALUE}` : url,
        }
      : {}),
  };
}

/** `--token=...` keeps the name of its flag. */
function shownArgument(arg: string): string {
  const flag = /^--?[\w.-]+=/.exec(arg.slice(0, 100))?.[0];
  return `${flag !== undefined && !carriesKey("", flag.slice(0, -1)) ? flag : ""}${REDACTED_VALUE}`;
}

/** An address is often the key itself (`https://host/s/a1b2c3d4e5/mcp`), so for showing it a shorter run counts too. */
const keyInPath = (url: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#]*([^\s]*)$/i
    .exec(url.trim())?.[1]
    ?.split(/[/?#&=]/)
    .some((part) => /^[A-Za-z0-9]{10,}$/.test(part) && mixed(part)) === true;

/** Scheme, host and port of a server's address. The rest of it, or all of it when it cannot be read, is left out. */
export function shownAddress(url: string): string {
  if (url.length > LONGEST_TEXT) url = url.slice(0, LONGEST_TEXT);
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
