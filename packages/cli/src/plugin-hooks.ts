/**
 * The hooks of installed plugins that were made for another tool. They run with the person's full access, so they need two yes:
 * one to exactly these commands in exactly these files (`omega plugins add` shows them), and the one to the folder (chat/lifecycle-hooks.ts).
 *
 * The first one is kept apart from the plugin's own approval: whoever installed a plugin before hooks could run was told that
 * they do not, and an update is no answer to a question that nobody asked. Such a plugin works as before, without its hooks.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type { InstalledOmegaPlugin } from "@omega/core";
import { connectHomeDir } from "./connect/store.js";
import { changeHomeRecord, readHomeRecord } from "./home-record.js";
import { ownField } from "./own-fields.js";
import { readImportedPluginHooks, type ImportedPluginHooks } from "./plugin-import.js";
import { pluginIntegrityCheck, readPluginRegistry } from "./plugin-store.js";

const PROTOCOL = "omega-plugin-hook-approvals/v1";
type Approvals = Readonly<Record<string, string>>;

const approvalsPath = (env: NodeJS.ProcessEnv): string =>
  path.join(connectHomeDir(env), "plugin-hook-approvals.json");

/** Undefined for a file that is there and cannot be read: then no hook of a plugin runs. */
const readApprovals = (env: NodeJS.ProcessEnv): Approvals | undefined =>
  readHomeRecord<Approvals>(
    approvalsPath(env),
    (value) => {
      const approved = value["approved"];
      if (value["protocol"] !== PROTOCOL || typeof approved !== "object" || approved === null)
        return undefined;
      const entries = Object.entries(approved);
      return entries.every((entry): entry is [string, string] => typeof entry[1] === "string")
        ? Object.fromEntries(entries)
        : undefined;
    },
    {},
  );

/** The files, their folder and the commands made of them: another one of these is another question. */
function whatIsApproved(plugin: InstalledOmegaPlugin, { config }: ImportedPluginHooks): string {
  const held = [plugin.root, plugin.integrity.fingerprint, config];
  return createHash("sha256").update(JSON.stringify(held)).digest("hex");
}

/** The person saw the commands of `plugin` and said yes to them. */
export function approvePluginHooks(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const hooks = readImportedPluginHooks(plugin.root);
  if (hooks.count === 0) return;
  changeHomeRecord(approvalsPath(env), () => {
    const approved = readApprovals(env);
    if (approved === undefined) throw new Error(`${approvalsPath(env)} cannot be read`);
    return {
      protocol: PROTOCOL,
      approved: { ...approved, [plugin.id]: whatIsApproved(plugin, hooks) },
    };
  });
}

export const pluginHooksAreApproved = (
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv = process.env,
): boolean =>
  ownField(readApprovals(env) ?? {}, plugin.id) ===
  whatIsApproved(plugin, readImportedPluginHooks(plugin.root));

/** One line for each hook: when it runs, and the command as the plugin has it. */
export function pluginHookLines({ config }: ImportedPluginHooks): readonly string[] {
  return Object.entries(config.hooks).flatMap(([event, hooks]) =>
    hooks.map(({ matcher, command }) => {
      const tools = matcher === undefined ? "" : ` (${[matcher].flat().join(", ")})`;
      // The first two lines only name the folder of the plugin (plugin-import.ts, hookCommand).
      const written = [command].flat().at(-1)!.split("\n").slice(2).join("\n");
      return `${event}${tools}: ${written}`;
    }),
  );
}

export interface PluginHooksInForce {
  readonly id: string;
  /** A document for `parseLifecycleHooksConfig`. */
  readonly config: ImportedPluginHooks["config"];
}

/**
 * Asked before every step of a chat, like the hooks of a project: each time the plugin has to be the one that was approved, down to
 * a file that is new in it or in what it installed. Without an approved hook, which is nearly everybody, this reads one small file.
 */
export function pluginHooksInForce(
  env: NodeJS.ProcessEnv = process.env,
): readonly PluginHooksInForce[] {
  const approved = readApprovals(env) ?? {};
  if (Object.keys(approved).length === 0) return [];
  return readPluginRegistry(env)
    .plugins.filter(
      (plugin) =>
        plugin.enabled &&
        ownField(approved, plugin.id) !== undefined &&
        pluginIntegrityCheck(plugin).status === "ok" &&
        pluginHooksAreApproved(plugin, env),
    )
    .map((plugin) => ({ id: plugin.id, config: readImportedPluginHooks(plugin.root).config }));
}
