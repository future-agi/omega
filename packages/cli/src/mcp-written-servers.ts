/**
 * The `mcpServers` setting as a person or another tool wrote it: Omega's list of entries with a `name`, or the map from
 * a name to its settings that Claude Code, Cursor, Gemini CLI and others use. Read here for every command and for the
 * chat, and written back so that each entry nobody asked to change stays as it was, also one Omega does not understand.
 */
import type { McpServerEntry } from "./mcp-command.js";
import { normalizeMcpServer } from "./import/mcp-normalize.js";
import { ownField } from "./own-fields.js";

type Fields = Record<string, unknown>;

export interface WrittenMcpServer {
  /** The entry's name, or its place in the list when it has none. */
  readonly label: string;
  readonly name?: string;
  readonly raw: unknown;
  /** How Omega reads the entry, without the settings of a wrong type. Absent when the entry is not understood. */
  readonly server?: McpServerEntry;
  /** Why the entry is not understood, or which settings have a wrong type. */
  readonly problem?: string;
}

const LISTS = ["args", "enabledTools", "disabledTools", "nonSecretHeaders"];
const MAPS = ["env", "headers"];
const TEXTS = ["command", "url", "cwd", "authTokenEnv", "authHeader", "authPrefix", "transport"];
const FLAGS = ["trusted", "enabled", "disabled"];
/** Other tools' names for settings that Omega has under a name of its own. */
const OTHER_NAMES = new Set([
  "name",
  "serverUrl",
  "server_url",
  "httpUrl",
  "environment",
  "env_vars",
  "http_headers",
  "env_http_headers",
  "auth_token_env",
  "bearer_token_env_var",
  "disabled",
]);

const asFields = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
const own = (fields: Fields, key: string): unknown =>
  Object.hasOwn(fields, key) ? fields[key] : undefined;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isText = (value: unknown): value is string => typeof value === "string";

/** The settings of an entry that Omega can use, and what is wrong with the others. */
function usable(raw: Fields): { readonly fields: Fields; readonly problem?: string } {
  const wrong: string[] = [];
  const kept = Object.entries(raw).flatMap(([key, value]): [string, unknown][] => {
    if (value === undefined) return [];
    if (LISTS.includes(key)) {
      if (Array.isArray(value) && value.every(isText)) return [[key, value]];
      wrong.push(`"${key}" must be a list of strings`);
      return Array.isArray(value) ? [[key, value.filter(isText)]] : [];
    }
    const [fits, must] = MAPS.includes(key)
      ? [asFields(value) !== undefined, 'an object of KEY: "value" pairs']
      : TEXTS.includes(key)
        ? [isText(value), "a string"]
        : FLAGS.includes(key)
          ? [typeof value === "boolean", "true or false"]
          : [true, ""];
    if (fits) return [[key, value]];
    wrong.push(`"${key}" must be ${must}`);
    return [];
  });
  return {
    fields: Object.fromEntries(kept),
    ...(wrong.length > 0 ? { problem: wrong.join(", ") } : {}),
  };
}

/** An entry of another tool's map in Omega's own words. What Omega has no word for stays in it. */
function inOwnWords(name: string, raw: Fields): Fields | undefined {
  const read = normalizeMcpServer(name, raw);
  if (read === undefined) return undefined;
  const kept = Object.fromEntries(Object.entries(raw).filter(([key]) => !OTHER_NAMES.has(key)));
  const { env: _env, headers: _headers, ...rest } = kept;
  const remote = read.command === undefined;
  const url = ownField(read, "url");
  // The kind of server is not said: these tools try both transports, so Omega does too.
  const either =
    remote &&
    own(raw, "type") === undefined &&
    own(raw, "httpUrl") === undefined &&
    own(raw, "authQueryParam") === undefined;
  const transport = remote ? (read.remoteTransport ?? (either ? "auto" : undefined)) : undefined;
  return {
    name,
    ...rest,
    ...(read.command !== undefined ? { command: read.command } : {}),
    ...(Array.isArray(raw.command) && read.args !== undefined ? { args: read.args } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(own(raw, "transport") === undefined && transport !== undefined ? { transport } : {}),
    ...(read.env !== undefined ? { env: read.env } : {}),
    ...(read.headers !== undefined ? { headers: read.headers } : {}),
    ...(read.authTokenEnv !== undefined ? { authTokenEnv: read.authTokenEnv } : {}),
    ...(read.enabled === false ? { enabled: false } : {}),
  };
}

/** A list entry with other tools' `disabled: true` as Omega says it: off, also beside an `enabled: true`. */
function switchedOff(fields: Fields): Fields {
  if (typeof own(fields, "disabled") !== "boolean") return fields;
  const { disabled, ...rest } = fields;
  return disabled === true ? { ...rest, enabled: false } : rest;
}

function readEntry(raw: unknown, key: string | undefined, place: number): WrittenMcpServer {
  const fields = asFields(raw);
  const written = key ?? (fields === undefined ? undefined : own(fields, "name"));
  const name = isText(written) ? written : undefined;
  const slot = {
    label: name === undefined ? `entry ${place + 1}` : JSON.stringify(name),
    ...(name !== undefined ? { name } : {}),
    raw,
  };
  if (fields === undefined) return { ...slot, problem: "it is not an object with settings" };
  if (name === undefined) return { ...slot, problem: "it has no name" };
  if (key?.trim() === "") return { ...slot, problem: "its name is empty" };
  const entry = key === undefined ? switchedOff(fields) : inOwnWords(key, fields);
  if (entry === undefined || !(isText(own(entry, "command")) || isText(own(entry, "url")))) {
    return { ...slot, problem: "it has no command and no url" };
  }
  // What is wrong is named in the words of the file.
  const { problem } = usable(fields);
  return {
    ...slot,
    server: usable(entry).fields as unknown as McpServerEntry,
    ...(problem !== undefined && (key === undefined || !Array.isArray(fields.command))
      ? { problem }
      : {}),
  };
}

/** The entries of `mcpServers`, or undefined when the value is neither a list nor a map. A missing value has none. */
export function writtenMcpServers(value: unknown): readonly WrittenMcpServer[] | undefined {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((raw, place) => readEntry(raw, undefined, place));
  const map = asFields(value);
  return map === undefined
    ? undefined
    : Object.entries(map).map(([name, raw], place) => readEntry(raw, name, place));
}

/** A server for `omega mcp get`: an entry of a list as it was written, also with the settings of a wrong type. */
export function serverAsWritten({ raw, server }: WrittenMcpServer): McpServerEntry | undefined {
  const fields = asFields(raw);
  if (server === undefined || fields === undefined || own(fields, "name") !== server.name)
    return server;
  return switchedOff(fields) as unknown as McpServerEntry;
}

/** A server for `omega mcp list`: the settings Omega uses, with the arguments of a list's entry as they were written. */
export function serverAsShown({ raw, server }: WrittenMcpServer): McpServerEntry | undefined {
  const fields = asFields(raw);
  if (server === undefined || fields === undefined || own(fields, "name") !== server.name)
    return server;
  const args = own(fields, "args");
  return Array.isArray(args) || isText(args) ? { ...server, args: args as string[] } : server;
}

/** What the chat reads its servers from: the entries of a list, and the servers of a map. */
export function mcpServerEntries(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) {
    return value.map((entry) => {
      const fields = asFields(entry);
      return fields === undefined ? entry : switchedOff(fields);
    });
  }
  return (writtenMcpServers(value) ?? []).flatMap(({ server }) =>
    server === undefined ? [] : [server],
  );
}

/** The part of a settings file that holds the servers, as `pickChatConfig` finds it. */
export function mcpServersHost(settings: Fields): Fields {
  return settings.chat !== null && typeof settings.chat === "object"
    ? (settings.chat as Fields)
    : settings;
}

/** The entry to write for `server`: as it was when nothing changed, else with every setting the change did not touch. */
function rewritten(slot: WrittenMcpServer, server: McpServerEntry, inMap: boolean): unknown {
  if (same(server, slot.server)) return slot.raw;
  const [before, after] = [slot.server as unknown as Fields, server as unknown as Fields];
  const raw = slot.raw as Fields;
  // As in `omega mcp edit`: nothing of the earlier entry follows its name to another program or address.
  const sameServer = ["command", "args", "cwd", "url"].every((key) =>
    same(own(before, key), own(after, key)),
  );
  const untouched = Object.entries(raw).filter(
    ([key, value]) =>
      sameServer &&
      !(inMap && (OTHER_NAMES.has(key) || (key === "command" && Array.isArray(value)))) &&
      !(key === "disabled" && typeof value === "boolean") &&
      !same(value, own(before, key)) &&
      same(own(after, key), own(before, key)),
  );
  return Object.fromEntries([...Object.entries(after), ...untouched]);
}

const withoutName = (entry: unknown): unknown =>
  Object.fromEntries(Object.entries(entry as Fields).filter(([key]) => key !== "name"));

/**
 * `mcpServers` with exactly `servers` among the entries Omega understands, in the form the file has. Entries that are not
 * understood stay. `refusal` says why the value cannot be written without losing something.
 */
export function withMcpServers(
  value: unknown,
  servers: readonly McpServerEntry[],
): { readonly value: unknown } | { readonly refusal: string } {
  const slots = writtenMcpServers(value);
  if (slots === undefined)
    return { refusal: '"mcpServers" is neither a list nor a map of servers' };
  const inMap = asFields(value) !== undefined;
  const left = [...servers];
  const kept = slots.flatMap((slot): { readonly name: string; readonly raw: unknown }[] => {
    const name = slot.name ?? "";
    if (slot.server === undefined) return [{ name, raw: slot.raw }];
    const at = left.findIndex((server) => server.name === slot.name);
    if (at === -1) return [];
    const [server] = left.splice(at, 1) as [McpServerEntry];
    const raw = rewritten(slot, server, inMap);
    return [{ name, raw: inMap && raw !== slot.raw ? withoutName(raw) : raw }];
  });
  const taken = slots.find(
    (slot) => slot.server === undefined && left.some((server) => server.name === slot.name),
  );
  if (taken !== undefined)
    return { refusal: `it already has ${taken.label}, and ${taken.problem}` };
  if (!inMap) return { value: [...kept.map(({ raw }) => raw), ...left] };
  return {
    value: Object.fromEntries([
      ...kept.map(({ name, raw }) => [name, raw] as const),
      ...left.map((server) => [server.name, withoutName(server)] as const),
    ]),
  };
}

/** One line for the entries that are not understood and one for the settings that are left out; none when all is well. */
export function writtenMcpServerNotes(
  value: unknown,
  file: string,
  shown: (text: string) => string,
): readonly string[] {
  const slots = writtenMcpServers(value);
  if (slots === undefined) {
    return [
      `note: "mcpServers" in ${file} is neither a list nor a map of servers, so none is read from it.`,
    ];
  }
  const named = (understood: boolean): string =>
    slots
      .filter(
        ({ problem, server }) => problem !== undefined && (server !== undefined) === understood,
      )
      .map(({ label, problem }) => `${shown(label)} (${problem})`)
      .join(", ");
  const [unread, partly] = [named(false), named(true)];
  return [
    ...(unread !== ""
      ? [`note: not understood in ${file}, left as it is and not started: ${unread}`]
      : []),
    ...(partly !== "" ? [`note: settings of a wrong type in ${file} are not used: ${partly}`] : []),
  ];
}
