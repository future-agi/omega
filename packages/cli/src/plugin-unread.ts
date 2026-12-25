/**
 * What of a plugin could not be read. The fingerprint does not cover it, so every surface names it instead of calling the
 * plugin "available" or "ok". A server whose own program cannot be read cannot start: a new plugin with one is refused, and
 * of an installed one only that server is left out.
 */
import { accessSync, closeSync, constants, openSync, statSync } from "node:fs";
import path from "node:path";

import {
  describeOmegaPluginAvailability,
  resolveOmegaPluginAvailability,
  resolveOmegaPluginMcpServers,
  resolveOmegaPluginPlaceholders,
  type InstalledOmegaPlugin,
  type OmegaPluginAvailability,
  type OmegaPluginAvailabilityOptions,
  type OmegaPluginIntegrityCheck,
  type OmegaPluginManifest,
  type OmegaPluginResolution,
  type OmegaPluginResolveOptions,
} from "@omega/core";
import { printableName } from "./consent-text.js";

export interface PluginUnreadEntry {
  /** Relative to the plugin, with `/`; a folder ends in `/`. */
  readonly path: string;
  readonly reason: string;
}

/** A server that cannot start because its own program, `path`, cannot be read. */
export interface PluginUnreadServer extends PluginUnreadEntry {
  readonly server: string;
}

/** What a check could not read; a field is absent when it would be empty. */
export interface PluginUnread {
  readonly unread?: readonly PluginUnreadEntry[];
  readonly unreadServers?: readonly PluginUnreadServer[];
}

/** With `ok`, the files match what was approved, and what is named here was not read. */
export type PluginIntegrityCheck = OmegaPluginIntegrityCheck & PluginUnread;
export type PluginAvailability = OmegaPluginAvailability & PluginUnread;

/** How many unread entries a line names before `and N more`. */
const NAMED_ENTRIES = 5;

const codeOf = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

/** The file or folder is there, but this user may not look at it. */
export const isAccessRefused = (error: unknown): boolean =>
  codeOf(error) === "EACCES" || codeOf(error) === "EPERM";

export function unreadEntry(
  root: string,
  abs: string,
  error: unknown,
  kind: "file" | "folder" = "file",
): PluginUnreadEntry {
  const relative = path.relative(root, abs).split(path.sep).join("/");
  return {
    path: kind === "folder" ? `${relative === "" ? "." : relative}/` : relative,
    reason: isAccessRefused(error) ? "permission denied" : (codeOf(error) ?? "it cannot be read"),
  };
}

/** One entry per path, in a stable order: two walks can meet the same file. */
export function sortedUnread(entries: readonly PluginUnreadEntry[]): readonly PluginUnreadEntry[] {
  return [...new Map(entries.map((entry) => [entry.path, entry])).values()].sort((a, b) =>
    a.path < b.path ? -1 : 1,
  );
}

/** `not read: notes.txt (permission denied), so a change there is not noticed` */
export function unreadWords(unread: readonly PluginUnreadEntry[]): string {
  const named = unread.slice(0, NAMED_ENTRIES).map((entry) => `${entry.path} (${entry.reason})`);
  const more = unread.length > NAMED_ENTRIES ? [`and ${unread.length - NAMED_ENTRIES} more`] : [];
  return `not read: ${[...named, ...more].join(", ")}, so a change there is not noticed`;
}

/** Only the fields that hold something. */
export const whatWasUnread = (read: Required<PluginUnread>): PluginUnread => ({
  ...(read.unread.length > 0 ? { unread: read.unread } : {}),
  ...(read.unreadServers.length > 0 ? { unreadServers: read.unreadServers } : {}),
});

/** Why a plugin with such a server is not installed. */
export const refusalWords = ({ server, path: file, reason }: PluginUnreadServer): string =>
  `the server "${server}" runs ${file}, which cannot be read (${reason}): let your user read it, then try again`;

/** `the server "words" is not started: it runs server.mjs, which cannot be read (permission denied)` */
const leftOutWords = ({ server, path: file, reason }: PluginUnreadServer): string =>
  `the server "${server}" is not started: it runs ${file}, which cannot be read (${reason})`;

/** What an installed plugin does without, then what else of it was not read. */
function missingWords({ unread = [], unreadServers = [] }: PluginUnread): string {
  const others = unread.filter(
    (entry) => !unreadServers.some((server) => server.path === entry.path),
  );
  return [
    ...unreadServers.map(leftOutWords),
    ...(others.length > 0 ? [unreadWords(others)] : []),
  ].join("; ");
}

/**
 * A row of `omega plugins verify` whose files match. What was not read was not verified, but the plugin starts: no failure.
 * A server that does not start is one, also when the rest of the plugin starts.
 */
export function verifiedRow(plugin: InstalledOmegaPlugin, check: PluginUnread) {
  const fingerprint = `sha256:${plugin.integrity.fingerprint.slice(0, 16)}`;
  if (check.unread === undefined && check.unreadServers === undefined)
    return { status: "ok" as const, detail: fingerprint };
  const { unread, unreadServers } = check;
  return {
    status: unreadServers === undefined ? ("partial" as const) : ("unreadable" as const),
    detail:
      unreadServers === undefined ? `${fingerprint}; ${missingWords(check)}` : missingWords(check),
    ...(unread === undefined ? {} : { unread }),
    ...(unreadServers === undefined ? {} : { unreadServers }),
  };
}

/** What `omega plugins verify` says below its rows about the ones that failed. */
export function failedRowsWords(
  failed: readonly { readonly status: string; readonly unreadServers?: unknown }[],
): string {
  const count = (status: string, partly = false): number =>
    failed.filter((row) => row.status === status && (row.unreadServers !== undefined) === partly)
      .length;
  const kinds = [
    [
      count("drifted"),
      "changed on disk since install and will NOT be started until re-approved.",
      "Read the diff, then re-run 'omega plugins add <dir>' to re-record, or 'omega plugins remove <id>'.",
    ],
    [
      count("unreadable"),
      "cannot be read and will NOT be started.",
      "Put that right and verify again, or run 'omega plugins remove <id>'.",
    ],
    [
      count("unreadable", true),
      "will start without the server named above.",
      "Let your user read its program, then re-run 'omega plugins add <dir>' to approve that file too.",
    ],
  ] as const;
  return kinds
    .filter(([plugins]) => plugins > 0)
    .map(([plugins, what, todo]) => `${plugins} plugin(s) ${what}\n${todo}`)
    .join("\n");
}

/** The availability the runtime decides, with what the check behind it could not read. */
export function pluginAvailability(
  plugin: InstalledOmegaPlugin,
  options: Omit<OmegaPluginAvailabilityOptions, "integrityOf"> & {
    readonly integrityOf: (plugin: InstalledOmegaPlugin) => PluginIntegrityCheck;
  },
): PluginAvailability {
  let missing: PluginUnread = {};
  const availability = resolveOmegaPluginAvailability(plugin, {
    ...options,
    integrityOf: (entry) => {
      const { unread = [], unreadServers = [], ...check } = options.integrityOf(entry);
      missing = whatWasUnread({ unread, unreadServers });
      return check;
    },
  });
  return { ...availability, ...missing };
}

/** The servers that start, as the runtime decides it, without those whose program cannot be read: these are `skipped`. */
export function resolveReadablePluginServers(
  plugins: readonly InstalledOmegaPlugin[],
  options: Omit<OmegaPluginResolveOptions, "integrityOf"> & {
    readonly integrityOf: (plugin: InstalledOmegaPlugin) => PluginIntegrityCheck;
  },
): OmegaPluginResolution {
  const leftOut = new Map<string, { pluginId: string; detail: string }>();
  const { servers, skipped } = resolveOmegaPluginMcpServers(plugins, {
    ...options,
    integrityOf: (plugin) => {
      const check = options.integrityOf(plugin);
      for (const entry of check.unreadServers ?? [])
        leftOut.set(`${plugin.id}.${entry.server}`, {
          pluginId: plugin.id,
          detail: printableName(leftOutWords(entry)),
        });
      return check;
    },
  });
  return {
    servers: servers.filter((server) => !leftOut.has(server.name)),
    skipped: [
      ...skipped,
      ...servers.flatMap((server) => {
        const why = leftOut.get(server.name);
        if (why === undefined) return [];
        const { pluginId, detail } = why;
        const availability = { status: "unreadable" as const, detail };
        return [
          {
            pluginId,
            reason: { kind: "unavailable" as const, availability },
            note: `${pluginId}: ${detail}`,
          },
        ];
      }),
    ],
  };
}

export function describePluginAvailability(availability: PluginAvailability): string {
  const words = describeOmegaPluginAvailability(availability);
  const missing = missingWords(availability);
  return missing === "" ? words : `${words}, but ${missing}`;
}

/** Why a file that is there cannot be read; undefined when it can be, or when there is no such file. */
function refusedRead(abs: string): unknown {
  try {
    if (!statSync(abs).isFile()) return undefined;
    closeSync(openSync(abs, "r"));
    return undefined;
  } catch (error) {
    return codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR" ? undefined : error;
  }
}

function isExecutable(abs: string): boolean {
  try {
    accessSync(abs, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Programs that run the file named after them. For any other command, a file in `args` may be data that it can do without. */
const RUNS_ITS_FILE =
  /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl|php|bash|dash|sh|zsh)(?:\.exe)?$/iu;

/** Options without a value in all of these. After any other one, the next argument may be its value and not the program. */
const TAKES_NO_VALUE = new Set(["--", "-u", "-x", "--no-warnings", "--enable-source-maps"]);

/** The argument that an interpreter runs when it names a file: the first one, after nothing but those options. */
function interpretedFile(command: string, args: readonly string[]): string | undefined {
  return RUNS_ITS_FILE.test(path.basename(command))
    ? args.find((value) => !TAKES_NO_VALUE.has(value))
    : undefined;
}

/**
 * The servers that cannot start because their own program cannot be read: the plugin's file that `command` names, or the
 * one an interpreter runs (`node ./server.mjs`). Only certain cases: a compiled program that may be run but not read does
 * start, so it is not one of them, and neither is a file that may be data. Those are named as not read.
 */
export function unreadServerPrograms(
  root: string,
  manifest: OmegaPluginManifest,
): readonly PluginUnreadServer[] {
  const rootAbs = path.resolve(root);
  const inPlugin = (value: string): string | undefined => {
    const named = resolveOmegaPluginPlaceholders(value, { pluginRoot: rootAbs, config: {} });
    const abs = path.resolve(rootAbs, named);
    const relative = path.relative(rootAbs, abs);
    return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
      ? undefined
      : abs;
  };
  return manifest.contributes.mcpServers.flatMap((server) => {
    if (server.command === undefined) return [];
    const own = server.command.includes("/") ? inPlugin(server.command) : undefined;
    const interpreted = interpretedFile(server.command, server.args ?? []);
    // A bare word is not a file of the plugin: the server would look for it in the folder it runs in.
    const program =
      own ??
      (interpreted !== undefined && /^(?:\.{1,2}[\\/]|\$\{|[\\/])/u.test(interpreted)
        ? inPlugin(interpreted)
        : undefined);
    if (program === undefined || (program === own && isExecutable(program))) return [];
    const error = refusedRead(program);
    if (error === undefined) return [];
    return [{ server: server.name, ...unreadEntry(rootAbs, program, error) }];
  });
}
