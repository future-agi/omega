/**
 * How Omega shows the command or address of an MCP server. The program, the names of its options and a value that is
 * known to be harmless are shown. Other values read `[hidden]`, because no rule can tell each password from an ordinary
 * word. A word in the place of a package, script, host or model name is shown, whatever it is. `omega mcp get <name>`
 * prints the entry itself, with the credentials that can be recognised masked.
 */
import { isKeyMaterial, isSecretName, programName } from "./migrate/mcp-secrets.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";

export interface ShownMcpServer {
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
}

const HIDDEN = "[hidden]";
const SCRIPT = "[a script, not shown]";

const REFERENCE = /^\$\{(?:env:|input:|config:)?\w+\}$/u;
const SHELL = /^(?:sh|bash|zsh|dash|ash|ksh|fish|cmd|powershell|pwsh)$/u;
const SCRIPT_FLAG = /^(?:-[a-z]*c|\/[ck]|-command|-encodedcommand|-enc?)$/iu;
/** Programs whose first word is a package. */
const RUNS_PACKAGE = /^(?:npx|pnpx|bunx|uvx)$/u;
/** Programs that take a word such as `run` first, and what to run after it. */
const TAKES_VERB = /^(?:npm|pnpm|yarn|bun|deno|uv|pipx|docker|podman)$/u;
const CONTAINERS = /^(?:docker|podman)$/u;
const VERB = /^(?:run|exec|dlx|x|tool|start|compose)$/u;
/** Programs whose first word is a script file. */
const RUNS_FILE = /^(?:node|bun|deno|tsx|ts-node|python[\d.]*|ruby|php|perl|uv)$/u;
/**
 * Options after which the program, package or file of a launcher is still to come: [launcher, those without a value,
 * those with one]. After any other option the next word may be what runs, as in `python -m srv` and `node -e code`, so
 * all the words behind it count as the arguments of that.
 */
const BEFORE_PROGRAM: readonly (readonly [RegExp, RegExp, RegExp])[] = [
  [/^python[\d.]*$/u, /^-[bBdEiIOPqsSuvx]+$/u, /^-[WX]$/u],
  [
    /^(?:node|tsx|ts-node)$/u,
    /^--(?:inspect(?:-brk)?|enable-source-maps|watch|no-[a-z-]+|trace-[a-z-]+|experimental-(?:strip|transform)-types)$/u,
    /^(?:-[rCP]|--(?:require|import|(?:experimental-)?loader|env-file(?:-if-exists)?|max-old-space-size|conditions|tsconfig|project))$/u,
  ],
  [
    /^(?:deno|bun)$/u,
    /^(?:-[Aqb]|--(?:allow-[a-z-]+|deny-[a-z-]+|no-[a-z-]+|unstable[a-z-]*|quiet|silent|watch|hot|bun|smol))$/u,
    /^--(?:config|import-map|cert|env-file|preload|cwd)$/u,
  ],
  [/^(?:ruby|perl)$/u, /^-w$/u, /^-I$/u],
  [/^php$/u, /^-[nq]$/u, /^-[cd]$/u],
  [
    /^uvx?$/u,
    /^(?:-[qvn]|--(?:quiet|verbose|isolated|offline|frozen|locked|active|exact|all-extras|refresh|no-[a-z-]+))$/u,
    /^(?:-p|--(?:directory|project|with(?:-requirements|-editable)?|python|extra|group|(?:default-|extra-)?index(?:-url)?|env-file|package|from|config-file|cache-dir))$/u,
  ],
  [
    /^(?:npx|pnpx|bunx|npm|pnpm|yarn)$/u,
    /^(?:-[yqsg]|--(?:yes|no|quiet|silent|global|offline|prefer-offline|prefer-online|ignore-existing|bun|no-[a-z-]+))$/u,
    /^(?:-[pCFw]|--(?:package|registry|cache|userconfig|prefix|workspace|dir|cwd|filter))$/u,
  ],
  [/^pipx$/u, /^--(?:quiet|verbose|no-cache)$/u, /^--(?:spec|python|index-url|pip-args)$/u],
  [
    /^(?:docker|podman)$/u,
    /^(?:-[itdqP]+|--(?:rm|init|interactive|tty|detach|privileged|read-only|publish-all|quiet))$/u,
    /^(?:-[evpuwmhlfH]|--(?:env|env-file|volume|mount|publish|name|net(?:work)?|user|workdir|memory|cpus|entrypoint|platform|pull|add-host|hostname|label|gpus|device|tmpfs|dns|restart|security-opt|cap-add|cap-drop|shm-size|file|profile|project-name|project-directory|context|host))$/u,
  ],
  [
    /^(?:sh|bash|zsh|dash|ash|ksh|fish)$/u,
    /^(?:-[eluixv]+|--(?:login|norc|noprofile|posix))$/u,
    /^(?:-[oO]|--(?:rcfile|init-file))$/u,
  ],
  [/^sudo$/u, /^-[EHnSkbA]+$/u, /^-[ughpCDRT]$/u],
  [/^env$/u, /^-[i0]$/u, /^-[uC]$/u],
  [/^time$/u, /^-[pv]$/u, /^-[fo]$/u],
];
const PACKAGE_OPTION = /^--(?:package|from|with)$/u;
const WRAPPER = /^(?:exec|sudo|env|command|nohup|time|cross-env)$/u;

const LONG_OPTION = /^(--?[A-Za-z][A-Za-z\d]*(?:[-_.][A-Za-z\d]+)*)(?:([=:])([\s\S]*))?$/u;
const SINGLE_DASH_NAME =
  /^-(?:port|host|url|jar|cp|classpath|config|file|dir|path|log|debug|verbose|version|help|stdio|transport|token|password|user|key|name)$/iu;
const PLAIN_WORD = /^[A-Za-z\d][\w.-]{0,40}$/u;
const PACKAGE =
  /^(?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*(?:[/:][\w.-]+)*(?:@[\w.^~<>=*-]+|==[\w.]+)?$/iu;
const FILE_NAME = /\.(?:[cm]?[jt]s|py|rb|php|pl|sh|jar|json|ya?ml|toml|exe|cmd|bat|ps1)$/iu;
const PATH_START = /^(?:~|\.{1,2}|[A-Za-z]:)?[\\/]/u;
const PATH_PART = /^[\w.@+ ()-]*$/u;
/** Options whose value is a number, and those whose value is one of a few words, a machine or a product name. */
const AMOUNT =
  /^(?:port|timeout|limit|count|size|workers|threads|concurrency|retries|interval|max|min)$/u;
const CHOICE =
  /^(?:host|hostname|transport|level|format|region|model|project|package|language|locale)$/u;
const WORD = /^(?:stdio|sse|http|https|mcp|serve|server|start|run|exec|true|false|yes|no|on|off)$/u;
const URL_PART =
  /^(?:mcp|sse|api|rest|v\d+(?:\.\d+)?|messages?|https?|stream|streamable|rpc|jsonrpc|servers?|connect|public|health)?$/u;

/** `text`, an error about `server`, with its command and address as Omega shows them. */
export function shownMcpError(text: string, server: ShownMcpServer): string {
  let shown = text;
  for (const [part, asShown] of [
    [server.command, shownMcpCommand],
    [ownField(server, "url"), shownMcpUrl],
  ] as const) {
    if (part !== undefined && part !== "") shown = shown.split(part).join(asShown(part));
  }
  return shown;
}

/** The command line or address of `server` for a person: `npx -y some-server --token [hidden]`. */
export function shownMcpServer(server: ShownMcpServer): string {
  const url = ownField(server, "url");
  if (url !== undefined) return shownMcpUrl(url);
  // A file written by hand may hold a number or null in place of a word: it is shown by the same rules.
  const program = String(server.command ?? "?");
  const command = shownMcpCommand(program);
  // A command that is a line of its own has said all that can be shown.
  const known = command.includes(HIDDEN) ? "" : programName(program);
  return [command, ...shownArgs([server.args ?? []].flat().map(String), known)].join(" ");
}

/** The program of a command: all of a name or a path, and the first word of anything longer. */
export function shownMcpCommand(command: string): string {
  if (isPlainPath(command) || command === "?") return command;
  const [, name = "", rest = ""] = /^\s*([^\s=]+)([\s\S]*)$/u.exec(command) ?? [];
  if (/^=/u.test(rest) && isVariable(name)) return `${name}=${HIDDEN}`;
  return /^\s/u.test(rest) && isPlainPath(name) ? `${name} ${HIDDEN}` : HIDDEN;
}

/** An address: its host, the known parts of its path and the names of its query fields. */
export function shownMcpUrl(url: string): string {
  const [, scheme = "", authority = "", path = "", query = "", hash = ""] =
    /^([a-z][a-z\d+.-]*:\/\/)([^/?#\\\s]*)([^?#\\\s]*)(\?[^#\\\s]*)?(#[^\\\s]*)?$/iu.exec(url) ??
    [];
  if (scheme === "") return HIDDEN;
  const at = authority.lastIndexOf("@");
  const host = authority.slice(at + 1);
  const [, name = ""] =
    /^(\[[\da-f:.]+\]|[a-z\d](?:[a-z\d.-]*[a-z\d])?)(?::\d+)?$/iu.exec(host) ?? [];
  // A login can hold any character, also "/", "?" and "#": with an "@" behind the host, the host may be a part of it.
  const isLogin = (path + query + hash).includes("@");
  const isWholeHost = name === "localhost" || name.startsWith("[") || name.includes(".");
  if (
    name === "" ||
    isLogin ||
    (at < 0 && !isWholeHost) ||
    name.split(".").some((part) => isKeyMaterial(part))
  )
    return scheme + HIDDEN;
  const parts = path
    .split("/")
    .map((part) => (regExpTest(URL_PART, part) || regExpTest(REFERENCE, part) ? part : HIDDEN))
    .join("/");
  const fields = query
    .slice(1)
    .split("&")
    .map((field) => {
      const [, key = "", value = ""] = /^([a-z][\w.-]{0,30})=(.*)$/iu.exec(field) ?? [];
      if (key === "" || isKeyMaterial(key)) return HIDDEN;
      return `${key}=${regExpTest(REFERENCE, value) ? value : HIDDEN}`;
    });
  return (
    `${scheme}${at >= 0 ? `${HIDDEN}@` : ""}${host}${parts}` +
    (query.length > 1 ? `?${fields.join("&")}` : "") +
    (hash.length > 1 ? `#${HIDDEN}` : "")
  );
}

function shownArgs(args: readonly string[], first: string): string[] {
  let program = first;
  // What the next word without a dash is to the program: a word such as `run`, a package, a file, or nothing known.
  let next = expected(program);
  let option = "";
  // After `--` the launcher has no more options: a word with a dash is what runs, or an argument of that.
  let ended = false;
  const shown: string[] = [];
  for (const [index, arg] of args.entries()) {
    const name = option;
    option = "";
    const launcher = next === "" ? "" : program;
    if (name !== "" && !isBeforeProgram(launcher, name)) next = "";
    if (regExpTest(SHELL, program) && regExpTest(SCRIPT_FLAG, arg)) {
      const script = args[index + 1] ?? "";
      // `cmd /c npx some-server`: the words of a command, not a script.
      if (program === "cmd" && isPlainPath(script)) {
        program = "";
        next = "program";
        shown.push(arg);
        continue;
      }
      return [...shown, arg, SCRIPT];
    }
    if (regExpTest(REFERENCE, arg)) {
      if (name === "") next = "";
      shown.push(arg);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-" && !isSecretName(name)) {
      const text = arg === "--" ? arg : shownOption(arg, name);
      shown.push(text);
      if (arg === "--") {
        ended = true;
        continue;
      }
      if (ended) next = "";
      if (text === arg && !/[=:]/u.test(arg)) {
        option = next !== "" && takesNoValue(program, arg) ? "" : arg;
      } else if (!isBeforeProgram(program, /^--[^=:]+/u.exec(arg)?.[0] ?? arg.slice(0, 2))) {
        // The value is in the same word, as in `--eval=code` and `-msrv`.
        next = "";
      }
      continue;
    }
    if (name !== "") {
      shown.push(shownValue(name, arg, launcher));
      continue;
    }
    const role = next;
    next = "";
    if (role === "program" && isPlainPath(arg)) {
      program = programName(arg);
      next = expected(program);
      ended = false;
      shown.push(arg);
    } else if (role === "verb" && regExpTest(VERB, arg)) {
      if (arg === "tool" || arg === "compose") next = "verb";
      // `npm start` names its script, and the words behind it are the arguments of that.
      else if (arg !== "start" || regExpTest(CONTAINERS, program)) next = "package";
      shown.push(arg);
    } else if ((role === "package" || role === "verb") && isPackage(arg)) {
      // `bun srv.ts` has no verb, and `docker login` is not one that runs something.
      shown.push(role === "package" || regExpTest(FILE_NAME, arg) ? arg : HIDDEN);
    } else if (role === "file" && (isPlainPath(arg) || isPackage(arg))) shown.push(arg);
    else if (role === "program" && /^\w+=/u.test(arg)) {
      next = role;
      shown.push(shownAssignment(arg));
    } else shown.push(shownValue("", arg, ""));
  }
  return shown;
}

function takesNoValue(launcher: string, option: string): boolean {
  return BEFORE_PROGRAM.some(
    ([program, none]) => regExpTest(program, launcher) && regExpTest(none, option),
  );
}

/** Whether what `launcher` runs is still to come after `option` and its value. */
function isBeforeProgram(launcher: string, option: string): boolean {
  return (
    takesNoValue(launcher, option) ||
    BEFORE_PROGRAM.some(
      ([program, , one]) => regExpTest(program, launcher) && regExpTest(one, option),
    )
  );
}

function expected(program: string): "" | "program" | "verb" | "package" | "file" {
  if (regExpTest(WRAPPER, program)) return "program";
  if (regExpTest(RUNS_PACKAGE, program)) return "package";
  if (regExpTest(TAKES_VERB, program)) return "verb";
  return regExpTest(RUNS_FILE, program) || regExpTest(SHELL, program) ? "file" : "";
}

/** An option with its name alone. `-pword` may be `-p` with a value, and so may a word with a dash after `-p`. */
function shownOption(arg: string, before: string): string {
  if (/^-[a-z]$/iu.test(before) && !/^-(?:[a-z]|-[a-z]+(?:-[a-z]+)*)$/u.test(arg)) return HIDDEN;
  // Two or three letters are options joined together, as in `-sSu`, unless the first may take a value: `-pab`.
  if (/^-(?:[A-Za-z]|(?![akpuw])[A-Za-z]{2,3})$/iu.test(arg) || regExpTest(SINGLE_DASH_NAME, arg))
    return arg;
  const [, name = "", sign = "", value = ""] = LONG_OPTION.exec(arg) ?? [];
  if (name.length > 40 || isKeyMaterial(regExpReplace(name, /^-+/u, ""), "name")) return HIDDEN;
  if (name.startsWith("--") || regExpTest(SINGLE_DASH_NAME, name))
    return sign === "" ? name : `${name}${sign}${shownValue(name, value, "")}`;
  return before === "" && /^-[A-Za-z]/u.test(arg) ? `${arg.slice(0, 2)}${HIDDEN}` : HIDDEN;
}

/** The value of `option`, or a word that belongs to no option when that is "". `launcher`: whose option it is, or "". */
function shownValue(option: string, value: string, launcher: string): string {
  if (regExpTest(REFERENCE, value)) return value;
  if (isSecretName(option)) return HIDDEN;
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(value))
    return /^-[^-u]$/u.test(option) ? HIDDEN : shownMcpUrl(value);
  if (regExpTest(PACKAGE_OPTION, option) && launcher !== "" && isPackage(value)) return value;
  if (isLauncherSetting(launcher, option, value)) return value;
  // A bare name after `-e` is a variable to `docker run`, and may be anything to another program.
  if (/^(?:-e|--env)$/u.test(option) && (value.includes("=") || regExpTest(CONTAINERS, launcher)))
    return shownAssignment(value);
  if (option === "" && /^[A-Z]\w*=/u.test(value)) return shownAssignment(value);
  if (regExpTest(WORD, value) || value === "." || value === "..")
    return option.length === 2 ? HIDDEN : value;
  const words = regExpReplace(option, /([a-z\d])([A-Z])/gu, "$1-$2")
    .toLowerCase()
    .split(/[^a-z\d]+/u);
  const kind = words.at(-1) ?? "";
  if (regExpTest(AMOUNT, kind) && /^\d{1,9}(?:ms|s|m|h)?$/u.test(value)) return value;
  if (regExpTest(CHOICE, kind) && regExpTest(PLAIN_WORD, value) && !isKeyMaterial(value))
    return value;
  return option.length !== 2 && isFolder(value) ? value : HIDDEN;
}

/** The module of `python -m`, the package of `npx -p`, and the memory and port of `docker run -m -p`. */
function isLauncherSetting(launcher: string, option: string, value: string): boolean {
  if (option !== "-m" && option !== "-p") return false;
  if (regExpTest(CONTAINERS, launcher)) return /^[\d.:]+(?:[bkmg]|\/tcp|\/udp)?$/iu.test(value);
  if (option === "-m")
    return /^(?:python[\d.]*|uv)$/u.test(launcher) && regExpTest(PLAIN_WORD, value);
  return /^(?:npx|pnpx|bunx|npm|uvx?)$/u.test(launcher) && isPackage(value);
}

/** `NAME=value`, with the value hidden, or the name alone. */
function shownAssignment(text: string): string {
  const [name = "", ...value] = text.split("=");
  if (!isVariable(name)) return HIDDEN;
  if (value.length === 0) return name;
  return regExpTest(REFERENCE, value.join("=")) ? text : `${name}=${HIDDEN}`;
}

function isVariable(name: string): boolean {
  return /^[A-Z][A-Z\d_]{0,60}$/u.test(name) && !isKeyMaterial(name);
}

function isPackage(text: string): boolean {
  return (
    regExpTest(PACKAGE, text) &&
    !text.split(/[/:@]/u).some((part) => isKeyMaterial(part, "package"))
  );
}

/** A path with a folder in it, and not `/word`, which may be a password. */
function isFolder(text: string): boolean {
  return (
    isPlainPath(text) &&
    regExpTest(PATH_START, text) &&
    (/[\\/][^\\/]+[\\/][^\\/]/u.test(text) ||
      regExpTest(FILE_NAME, text) ||
      /^\/(?:tmp|data|home|workspace)\/?$/u.test(text))
  );
}

/** A name or a path without anything that could belong to an argument. */
function isPlainPath(text: string): boolean {
  const known = regExpReplace(
    text,
    /(?<=[\\/])(?:Program Files(?: \(x86\))?|Application Support)(?=[\\/])/gu,
    "x",
  );
  if (known === "" || known.startsWith("-") || /\s/u.test(known)) return false;
  return known
    .split(/[\\/]/u)
    .every(
      (part, index) =>
        (regExpTest(PATH_PART, part) || (index === 0 && /^(?:~|[A-Za-z]:)$/u.test(part))) &&
        !isKeyMaterial(part, "name"),
    );
}
