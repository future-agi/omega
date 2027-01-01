/**
 * Pure parser for the in-chat `/mcp add` command (Phase MCP slice 1). Turns the raw arg list (everything
 * after `/mcp add`) into a real `McpServerEntry`, OR a friendly error string. Kept pure + standalone so it
 * is unit-testable without the TUI: the live controller calls this, then writes the entry through the SAME
 * `addMcpServer` writer the `omega mcp add` CLI uses.
 *
 * Supported forms:
 *   /mcp add <name> <command> [args…] [--cwd DIR] [--env K=V …]  → stdio transport
 *   /mcp add <name> --url <url> [--header K=V …] [--token-env VAR]  → http (Streamable-HTTP) transport
 *
 * Governance: the caller forces `trusted:false` (gated) — an arbitrary server typed in-chat must NOT inherit
 * a permissive default; its tools require approval.
 *
 * What a server's own page says to run or to put into a settings file is taken as it stands:
 *   /mcp add claude mcp add --transport http <name> <url> -H "Name: value"   (or codex, gemini, any other program)
 *   /mcp add {"mcpServers":{"<name>":{"command":"npx","args":["-y","<package>"]}}}
 */
import { shownServer } from "../import/settings-secrets.js";
import { parseJsonText } from "../json-file.js";
import {
  addressWithoutScheme,
  configuredServers,
  longAddFlags,
  type McpCommandIo,
  type McpServerEntry,
  normalizeMcpJsonEntry,
  remoteTransport,
  selectMcpJsonConfig,
  splitKeyVal,
} from "../mcp-command.js";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import { wordToCopy } from "../copy-line.js";
import { hasHiddenPassword, withoutPasswords } from "./address-password.js";
import { SERVER_VALUES } from "./hidden-keys.js";
import { isValidMcpAuthHeader, isValidMcpAuthPrefix, type ChatMcpServerConfig } from "./config.js";
import { replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

function safeMcpText(value: string): string {
  return replaceControlCharsWithSpaces(sanitizeExternalTerminalText(value)).replace(/\s+/gu, " ").trim();
}

export type McpAddParse =
  | {
      readonly ok: true;
      readonly entry: McpServerEntry & Pick<ChatMcpServerConfig, "authHeader" | "authPrefix">;
      /** What the person should know about it, when the line asked for something else. */
      readonly note?: string;
    }
  | { readonly ok: false; readonly error: string };

const USAGE =
  "usage: /mcp add <name> <command> [args…] [--cwd DIR] [--env K=V] [-- <args…>] | /mcp add <name> --url <url> [--header K=V] [--token-env VAR [--token-header <name>] [--token-prefix <text>]]. The line or the JSON block on the server's own page can stand behind /mcp add as it is.";

/** Parse `words` = the tokens AFTER `/mcp add`, as the chat split them at blanks. */
export function parseMcpAddArgs(words: readonly string[]): McpAddParse {
  if (words.some(hasHiddenPassword)) return fail("the password in the address is hidden here. Write it in the place of [redacted], and send the line again.");
  const typed = lineIn(words);
  if (typed === undefined) return fail("a quote in the line is not closed. Copy the line whole.");
  const block = blockOf(typed);
  if (block !== undefined) return entryOfBlock(block);
  if (typed[0]?.startsWith("[") === true) return fail("this is a part of a settings file that Omega cannot read. Take the line with mcp add, or the JSON block, from the same page.");
  const joined = ownWords(typed);
  const argv = joined === undefined ? undefined : longAddFlags(joined);
  if (argv === undefined) return fail('a value starts with a quote that is not closed. Write it as --header "Name: value".');
  const positional: string[] = [];
  let commandAsTyped = false;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let cwd: string | undefined;
  let url: string | undefined;
  let authTokenEnv: string | undefined;
  let authHeader: string | undefined;
  let authPrefix: string | undefined;
  let transport: string | undefined;
  let scope: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    // Behind a local server's program, a flag that is none of Omega's own belongs to that program.
    const isOfProgram = positional.length > 1 && url === undefined && !isAddress(positional[1]!);
    if (arg === "--") {
      // Everything after a literal `--` is positional passthrough (server args that start with `--`).
      commandAsTyped = positional.length < 2;
      positional.push(...argv.slice(i + 1));
      break;
    }
    // `--json` is the chat surface's output flag, not an MCP server argument. It is handled by
    // the surrounding slash-command registry; accept it here so line mode and TUI share a parser.
    if (arg === "--json") continue;
    if (arg === "--url") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`--url needs a URL. ${USAGE}`);
      url = value;
      i += 1;
      continue;
    }
    if (arg === "--cwd") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a directory. ${USAGE}`);
      cwd = value;
      i += 1;
      continue;
    }
    if (!isOfProgram && arg === "--transport") {
      transport = argv[i + 1];
      if (transport === undefined || !TRANSPORTS.has(transport)) return fail(`--transport takes stdio, http, sse or auto. ${USAGE}`);
      i += 1;
      continue;
    }
    if (!isOfProgram && arg === "--scope") {
      scope = argv[i + 1];
      if (scope === undefined || !SCOPES.has(scope)) return fail(`--scope takes user, local or project. ${USAGE}`);
      i += 1;
      continue;
    }
    if (arg === "--token-env" || (!isOfProgram && (arg === "--auth-token-env" || arg === "--bearer-token-env-var"))) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a variable name. ${USAGE}`);
      authTokenEnv = value;
      i += 1;
      continue;
    }
    if (arg === "--token-header" || arg === "--token-prefix") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a value. ${USAGE}`);
      if (!(arg === "--token-header" ? isValidMcpAuthHeader(value) : isValidMcpAuthPrefix(value))) {
        return fail(`${arg} is invalid: use a permitted HTTP header name or a printable ASCII prefix of at most 32 characters.`);
      }
      if (arg === "--token-header") authHeader = value;
      else authPrefix = value;
      i += 1;
      continue;
    }
    if (arg === "--env" || arg === "--header") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs K=V. ${USAGE}`);
      const pair = splitKeyVal(value, arg);
      if (pair === undefined) return fail(arg === "--header" ? `--header expects "Name: value" or Name=value.` : `${arg} expects K=V.`);
      const { key, value: val } = pair;

      if (arg === "--env") env[key] = val;
      else headers[key] = val;
      i += 1;
      continue;
    }
    if (arg.startsWith("--") && !isOfProgram) return fail(`unknown flag ${arg.split("=")[0]}. ${USAGE}`);
    positional.push(arg);
  }

  const name = positional[0];
  if (name === undefined || name.trim().length === 0) return fail(`a server name is required. ${USAGE}`);
  if (name.startsWith("-")) return fail(`a server's name does not begin with "-". ${USAGE}`);
  const rest = positional.slice(1);
  if ((authHeader !== undefined || authPrefix !== undefined) && (!url || !authTokenEnv)) {
    return fail("--token-header / --token-prefix require both --url and --token-env.");
  }

  if (url === undefined && rest.length === 1 && isAddress(rest[0]!)) url = rest.pop(); // a bare address is the server
  if (url === undefined && transport !== undefined && transport !== "stdio") {
    return fail(`--transport ${transport} needs the server's address: /mcp add ${name} --transport ${transport} https://…`);
  }
  if (url !== undefined) {
    if (rest.length > 0) return fail('a --url (http) server takes no command; remove the extra arguments, or put a header that has a blank in quotes: --header "Name: value".');
    if (cwd !== undefined) return fail("--cwd applies to local stdio servers, not --url servers.");
    const entry: McpServerEntry = {
      name,
      url,
      trusted: false, ...remoteTransport(url, transport),
      ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
      ...(authHeader !== undefined ? { authHeader } : {}),
      ...(authPrefix !== undefined ? { authPrefix } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {})
    };
    return { ok: true, entry, ...savedWider(scope) };
  }

  const command = rest[0];
  if (command === undefined) return fail(`a command (or --url) is required. ${USAGE}`);
  if (authTokenEnv !== undefined || Object.keys(headers).length > 0) {
    return fail(`--header / --token-env apply to --url (http) servers only. Do they belong to ${command}? Then put -- in front of it: /mcp add ${name} -- ${command} …`);
  }
  const address = commandAsTyped ? undefined : addressWithoutScheme(command, cwd);
  if (address !== undefined) {
    return fail(`there is no program ${command}${cwd === undefined ? "" : " below --cwd"}, and it reads like a web address. For a remote server write the whole address: /mcp add ${name} ${address}`);
  }
  const args = rest.slice(1);
  const entry: McpServerEntry = {
    name,
    command,
    trusted: false,
    ...(args.length > 0 ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
  return { ok: true, entry, ...savedWider(scope) };
}

function fail(error: string): McpAddParse {
  return { ok: false, error: safeMcpText(withoutPasswords(error)) };
}

/**
 * `/mcp add …` as the chat shows it. The value of a header or of a variable is often a key that looks like none, so it
 * is left out: then, and for what was copied from a page, the line says what was understood. A line typed by hand
 * without such a value stands as it was typed.
 */
export function shownMcpAdd(typed: readonly string[], parsed: McpAddParse): string {
  const line = safeMcpText(`/mcp add ${typed.join(" ")}`);
  const values = regExpExec(SERVER_VALUES, line);
  if (!parsed.ok) {
    if (values === null) return line;
    const before = line.slice(0, values.index);
    return regExpTest(BLOCK, line.slice(values.index).trimStart()) ? `${before.replace(/["'`\s]+$/u, "")} { … }` : `${before} …`;
  }
  if (values === null && lineIn(typed)?.join(" ") === typed.join(" ")) return line;
  const { name, env, headers, cwd, authTokenEnv } = parsed.entry;
  const shown = shownServer(parsed.entry);
  const url = ownField(shown, "url");
  return safeMcpText([
    `/mcp add ${name}`,
    ...(url === undefined ? [shown.command ?? "", ...withoutValues(shown.args ?? [])] : [url]),
    ...(cwd === undefined ? [] : [`--cwd ${cwd}`]),
    ...(authTokenEnv === undefined ? [] : [`--token-env ${authTokenEnv}`]),
    ...Object.keys(headers ?? {}).map((header) => `--header "${header}: …"`),
    ...Object.keys(env ?? {}).map((variable) => `--env ${variable}=…`),
  ].join(" ")); // strips control/escape sequences and collapses line breaks
}

/** The words of a program, without the value behind `-e NAME=` and `--header "Name: "`. */
function withoutValues(args: readonly string[]): readonly string[] {
  const flags = new Set(["-e", "--env", "-H", "--header"]);
  const shown: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    const value = regExpExec(/^(?:--(?:env|header)=)?(["']?)/u, arg)!;
    if (!flags.has(args[at - 1] ?? "") && !value[0].startsWith("--")) {
      shown.push(arg);
      continue;
    }
    shown.push(arg.replace(/^((?:--(?:env|header)=)?[^=:]*[=:])[^]*$/u, "$1…"));
    // The value goes on until its quote is closed, where the words stand as they were typed.
    const quote = value[1]!;
    if (quote !== "" && !(arg.length > value[0].length && arg.endsWith(quote))) while (at + 1 < args.length && !args[(at += 1)]!.endsWith(quote));
  }
  return shown;
}

/** The beginning of a JSON block, or of its inner part. */
const BLOCK = /^["'`]?(?:"[^"]+"\s*:\s*)?\{/u;

const TRANSPORTS = new Set(["stdio", "http", "sse", "auto"]);
const isAddress = (word: string): boolean => /^https?:\/\//i.test(word);

const SCOPES = new Set(["user", "local", "project"]);

/** `/mcp add` saves a server for the person, for every folder. Where a line asks for less, the chat says so. */
const savedWider = (scope: string | undefined): { note?: string } =>
  scope === "local" || scope === "project"
    ? { note: `The line asks for ${scope === "local" ? "this folder" : "this project"} only. Omega saves the server for you, in every folder.` }
    : {};

/** What a page puts at the end of a line that goes on in the next one, for the shells of Linux, macOS and Windows. */
const GOES_ON = new Set(["\\", "`", "^"]);

/**
 * What stands behind `/mcp add`, without the marks around it. A line for another program, `claude mcp add …`, is a line
 * for a shell, so its quotes are read as a shell reads them. Undefined when such a quote is not closed. Words that were
 * typed by hand stay as they are.
 */
function lineIn(words: readonly string[]): readonly string[] | undefined {
  const bare = words[0]?.startsWith("```") === true ? words.slice(1, words.at(-1) === "```" ? -1 : undefined) : words;
  const line = ["$", "%", ">"].includes(bare[0] ?? "") ? bare.slice(1) : bare;
  const isAdd = line[1] === "mcp" && (line[2] === "add" || line[2] === "add-json");
  const command = isAdd ? 3 : line[1] === "--add-mcp" ? 2 : 0;
  if (command === 0 || !/^[a-z][\w.-]*$/iu.test(line[0]!)) return line;
  const rest = line.slice(command).filter((word) => !GOES_ON.has(word));
  return shellWords(rest.join(" ").replace(/[“”„]/gu, '"').replace(/[‘’]/gu, "'"));
}

/** The words of a line as a shell reads them: quotes hold one word together, `\` takes a blank or a quote as it is. */
function shellWords(line: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let at = 0; at < line.length; at += 1) {
    const sign = line[at]!;
    const next = line[at + 1] ?? "";
    if (sign === quote) quote = "";
    else if (quote === "" && (sign === '"' || sign === "'")) {
      quote = sign;
      word ??= "";
    } else if (quote === "" && sign === " ") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (sign === "\\" && next !== "" && quote !== "'" && (quote === "" ? " \"'\\$`" : '"\\$`').includes(next)) {
      word = `${word ?? ""}${next}`;
      at += 1;
    } else word = `${word ?? ""}${sign}`;
  }
  if (quote !== "") return undefined;
  return word === undefined ? words : [...words, word];
}

interface SettingsBlock {
  /** The name typed in front of the block. */
  readonly name?: string;
  readonly json: string;
  readonly behind: string;
}

/** The JSON block for a settings file, when it stands where a server's name or its command does. */
function blockOf(typed: readonly string[]): SettingsBlock | undefined {
  const line = typed.join(" ");
  // Many pages show only the inner part: "name": { … }
  const inner = /^"[^"]+"\s*:\s*\{/u.test(line);
  const at = inner ? 0 : [0, 1].find((place) => /^["'`]?\{/u.test(typed[place] ?? "")) ?? -1;
  const end = line.lastIndexOf("}");
  if (at === -1) return undefined;
  const from = inner ? 0 : line.indexOf("{", at === 0 ? 0 : typed[0]!.length);
  if (end === -1) return { json: line.slice(from), behind: "" }; // it was cut off: the reader says so
  const json = line.slice(from, end + 1);
  return {
    ...(at === 1 ? { name: typed[0]! } : {}),
    json: inner ? `{${json}}` : json,
    behind: line.slice(end + 1).replace(/^["'`,]+/u, "").trim(),
  };
}

function entryOfBlock({ name, json, behind }: SettingsBlock): McpAddParse {
  let scope: string | undefined;
  const flags = behind.split(" ").filter((word) => word !== "" && word !== "--json");
  if (flags[0] === "--scope" || flags[0] === "-s") {
    if (!SCOPES.has(flags[1] ?? "")) return fail(`--scope takes user, local or project. ${USAGE}`);
    [, scope] = flags.splice(0, 2);
  }
  if (flags.length > 0) return fail("words stand behind the last } of the block. Copy the block alone, from its first { to its last }.");
  let read: unknown;
  try {
    read = parseJsonText(json.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/gu, (_, text?: string) => text ?? "")); // a comma too many
  } catch (error) {
    return fail(`the block cannot be read: ${(error as Error).message}. Copy it whole, from its first { to its last }.`);
  }
  const settings = read as Record<string, unknown>;
  const servers = serversIn(settings);
  const names = Object.keys(servers ?? {});
  if (servers !== undefined && names.length > 1 && (name === undefined || !names.includes(name))) {
    return fail(`the block holds ${names.length} servers: ${names.join(", ")}. Write the one you want in front of it: /mcp add ${names[0]} { … }`);
  }
  const wanted = name ?? names[0];
  const chosen = servers === undefined
    ? selectMcpJsonConfig(settings, name)
    : wanted === undefined ? undefined : { name: wanted, config: ownField(servers, names.includes(wanted) ? wanted : names[0]!) };
  if (chosen === undefined) return fail("the block does not say how the server is called. Write a name in front of it: /mcp add NAME { … }");
  const called = chosen.name.trim().replace(/\s+/gu, "-"); // `/mcp enable NAME` takes one word
  if (called === "" || called.startsWith("-") || /\p{C}/u.test(called)) return fail("the name of the server in the block cannot be used. Write another one in front of it: /mcp add NAME { … }");
  const entry = normalizeMcpJsonEntry(called, chosen.config);
  if (entry === undefined) return fail('the block needs a "command" or a "url" for the server.');
  const { enabled: _enabled, ...kept } = entry;
  return { ok: true, entry: { ...kept, trusted: false }, ...savedWider(scope) };
}

/** The servers of a settings file by name: under the key each program uses, or the bare inner part. */
function serversIn(settings: Record<string, unknown>): Record<string, unknown> | undefined {
  const inside = [ownField(settings, "mcpServers"), ownField(settings, "servers"), ownField(ownMap(settings, "mcp") ?? {}, "servers"), ownField(settings, "context_servers")];
  const map = inside.find(isMap);
  if (map !== undefined) return map;
  const all = Object.values(settings);
  return all.length > 0 && all.every((value) => isMap(value) && normalizeMcpJsonEntry("x", value) !== undefined) ? settings : undefined;
}

const isMap = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function ownMap(from: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = ownField(from, key);
  return isMap(value) ? value : undefined;
}

/** An entry as text to compare, whether it is switched on or off: `/mcp enable` tries a failed one once more. */
export const whatItIs = ({ enabled: _enabled, ...entry }: McpServerEntry): string => JSON.stringify(entry);

/**
 * The entry whose place a new `/mcp add` of the same name may take, because it never worked and holds nothing that this
 * chat does not know: it stands as a failed `/mcp add` of this chat wrote it (`failedHere`, by name), or it is a recipe
 * whose gap nobody has filled in (`<path>`), with nothing else in it. Every other one stays: it may hold a key or a sign-in.
 */
export function unfinishedMcpServer(name: string, failedHere: ReadonlyMap<string, string>, io: McpCommandIo): McpServerEntry | undefined {
  const entry = configuredServers("user", io).find((server) => server.name === name);
  if (entry === undefined) return undefined;
  const { args = [], env = {}, headers, authTokenEnv, oauth } = entry;
  const holdsMore = headers !== undefined || authTokenEnv !== undefined || oauth !== undefined || Object.values(env).some((value) => value !== "");
  const hasGap = !holdsMore && args.some((arg) => /^<[^<>]+>$/u.test(arg));
  return hasGap || failedHere.get(name.toLowerCase()) === whatItIs(entry) ? entry : undefined;
}

/** Whether the entry saved as `name` is the one of this very line. What was saved beside it since does not count. */
export function isSameMcpLine(name: string, line: McpServerEntry, io: McpCommandIo): boolean {
  const saved = configuredServers("user", io).find((server) => server.name === name);
  if (saved === undefined || name !== line.name) return false;
  const { trusted: _trusted, env = {}, headers = {}, ...given } = line;
  const holds = (all: Readonly<Record<string, string>> | undefined, some: Readonly<Record<string, string>>): boolean =>
    Object.entries(some).every(([key, value]) => ownField(all ?? {}, key) === value);
  return holds(saved.env, env) && holds(saved.headers, headers) &&
    (["command", "args", "cwd", "url", ...Object.keys(given)] as (keyof McpServerEntry)[])
      .every((field) => JSON.stringify(ownField(saved, field)) === JSON.stringify(ownField(line, field)));
}

/** A name that is taken: what turns the server on that has it, and how to begin again. */
export function mcpNameTakenNote(name: string, io: McpCommandIo, chat: "full screen" | "line" = "full screen"): string {
  const saved = configuredServers("user", io).find((server) => server.name === name);
  const isOff = saved?.enabled === false;
  const gap = saved?.args?.find((arg) => /^<[^<>]+>$/u.test(arg));
  const safeName = safeMcpText(name) || "unnamed";
  const safeGap = gap !== undefined ? safeMcpText(gap) : undefined;
  const use = safeGap !== undefined ? `Its line still has a gap: ${safeGap}.` : isOff ? `It is switched off: /mcp enable ${safeName} turns it on.` : chat === "line" ? "It stays as it is." : `/mcp reconnect ${safeName} loads its tools.`;
  return `an MCP server named "${safeName}" is already configured. ${use} To set it up anew, run this in your shell first: omega mcp remove ${wordToCopy(safeName, "NAME")}`;
}

/** Omega's own flags that have a value: in front of a local server's program, or behind the address of a remote one. */
const TAKES_VALUE = new Set([
  "--header", "-H", "--env", "-e", "--url", "--cwd", "--transport", "-t", "--scope", "-s",
  "--token-env", "--auth-token-env", "--bearer-token-env-var", "--token-header", "--token-prefix",
]);
/** The ones that are Omega's behind the program too. */
const OWN_ANYWHERE = new Set(["--header", "--url", "--env"]);

/**
 * The typed words with each value of Omega's own flags as one word: the chat splits the typed line at blanks and keeps
 * the quotes, and `--flag=value` is one word. Every other word stays as typed, because a local server's command may need
 * its quotes. Undefined when a quote is not closed.
 */
function ownWords(typed: readonly string[]): string[] | undefined {
  const argv: string[] = [];
  let words = 0;
  let isRemote = false;
  for (let i = 0; i < typed.length; i += 1) {
    const arg = typed[i]!;
    if (arg === "--") return [...argv, ...typed.slice(i)];
    const isInFront = words < 2 || isRemote;
    const both = isInFront ? /^(--[a-z-]+)=([^]*)$/u.exec(arg) : null;
    const flag = both !== null && TAKES_VALUE.has(both[1]!) ? both[1]! : arg;
    if (!(isInFront ? TAKES_VALUE : OWN_ANYWHERE).has(flag)) {
      argv.push(words === 1 ? arg.replace(/^(["'])(https?:\/\/[^"']+)\1$/iu, "$2") : arg);
      if (!arg.startsWith("--")) words += 1;
      if (words === 2 && !arg.startsWith("--")) isRemote = isAddress(argv.at(-1)!);
      continue;
    }
    argv.push(flag);
    let value = flag === arg ? typed[i + 1] : both![2]!;
    if (value === undefined || (flag === arg && value.startsWith("--"))) continue; // what is missing is said where it is read
    if (flag === arg) i += 1;
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      while (value.length < 2 || !value.endsWith(quote)) {
        const next: string | undefined = typed[(i += 1)];
        if (next === undefined) return undefined;
        value += ` ${next}`;
      }
      value = value.slice(1, -1);
    }
    argv.push(value);
  }
  return argv;
}
