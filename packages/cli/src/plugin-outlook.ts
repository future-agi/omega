/**
 * What `omega plugins` says about how a plugin's local servers run: found out by the trial start a chat makes, not read
 * from the manifest, which can only ask.
 */
import type { InstalledOmegaPlugin } from "@omega/core";
import type { ChatMcpServerConfig } from "./chat/config.js";
import {
  computerCannotConfine,
  managedPluginConfinement,
  pluginServerOutlooks,
  runsAsScriptAdded,
  sharedTrialStarts,
  type PluginServerOutlook,
} from "./chat/plugin-confinement.js";
import { pluginSandboxOf } from "./chat/plugin-mcp-servers.js";
import { maskForDisplay } from "./environment-variable-name.js";
import {
  approvedBeforeSandbox,
  sandboxCommand,
  withoutSandboxLine,
} from "./plugin-earlier-approval.js";

/** Whether the plugin's local servers run without the sandbox because 1.9.0 or earlier approved it. */
export const runsAsBefore = (plugin: InstalledOmegaPlugin, env: NodeJS.ProcessEnv): boolean =>
  plugin.manifest.contributes.mcpServers.some((server) => server.command !== undefined) &&
  !managedPluginConfinement(env) &&
  approvedBeforeSandbox(plugin, env);

const localServers = (
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): readonly ChatMcpServerConfig[] =>
  plugin.manifest.contributes.mcpServers
    .filter((server) => server.command !== undefined)
    .map((server) => ({
      name: `${plugin.id}.${server.name}`,
      command: server.command!,
      pluginId: plugin.id,
      pluginSandbox: pluginSandboxOf(plugin, server, false, env),
    }));

export type SandboxAdvice = (
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
) => Promise<string>;
/**
 * How a plugin that was approved earlier gets into the sandbox, or that this computer has none for it. The plugins of one
 * list share a trial start, so a long list takes no longer than a short one.
 */
export function sandboxAdviser(): SandboxAdvice {
  const trials = sharedTrialStarts(true);
  return async (plugin, env) => {
    const problem = await computerCannotConfine(localServers(plugin, env), env, trials);
    return problem === undefined
      ? `To put it in the sandbox: ${sandboxCommand(plugin)}`
      : `This computer cannot make the sandbox${problem === "" ? "" : ` (${problem})`}.`;
  };
}
export const sandboxAdvice: SandboxAdvice = (plugin, env) => sandboxAdviser()(plugin, env);

/** How each local server of the plugin would run now, by the name it has in a chat. */
export async function pluginServersNow(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<string, PluginServerOutlook>> {
  const servers = localServers(plugin, env);
  const outlooks = runsAsBefore(plugin, env)
    ? servers.map(
        () => ({ runs: "without-limits", managed: false, approvedEarlier: true }) as const,
      )
    : await pluginServerOutlooks(servers, env);
  return new Map(servers.map((server, index) => [server.name, outlooks[index]!]));
}

/** The local servers of the plugin that run without limits because a script added it. */
const scriptAddedServers = (
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): readonly string[] =>
  managedPluginConfinement(env)
    ? []
    : plugin.manifest.contributes.mcpServers
        .filter((server) => server.command !== undefined && runsAsScriptAdded(plugin, server))
        .map((server) => `${plugin.id}.${server.name}`);

/** What `plugins add --yes` says on stderr in a script, with the switch that turns the limits on. */
export function scriptAddedLine(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const names = scriptAddedServers(plugin, env);
  return names.length === 0
    ? undefined
    : `${maskForDisplay(names.join(", "))} ${names.length === 1 ? "runs" : "run"} without limits, with your full access, as in Omega 1.9.0, because a script gave --yes. To turn the limits on, add --confine, or run: omega plugins enable ${plugin.id} --confined`;
}

/** The line in `plugins list`, `inspect` and `enable` for a plugin whose servers run without limits and nobody was asked. */
export async function withoutLimitsNote(
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
  advice = sandboxAdvice,
): Promise<string | undefined> {
  if (runsAsBefore(plugin, env)) return withoutSandboxLine(plugin, await advice(plugin, env));
  const names = scriptAddedServers(plugin, env);
  return names.length === 0
    ? undefined
    : `${maskForDisplay(names.join(", "))} ${names.length === 1 ? "runs" : "run"} without limits, because a script added the plugin with --yes. To turn the limits on: ${sandboxCommand(plugin)} --confine`;
}

/** The servers that a run with nobody to ask does not start on this computer, and the command that allows them. */
export function notStartedHereLine(
  outlooks: ReadonlyMap<string, PluginServerOutlook>,
  plugin: InstalledOmegaPlugin,
): string | undefined {
  const waiting = [...outlooks].filter(([, { runs }]) => runs === "not-started");
  if (waiting.length === 0) return undefined;
  const outlook = waiting[0]![1];
  const names = `${maskForDisplay(waiting.map(([name]) => name).join(", "))} ${waiting.length === 1 ? "does" : "do"} not start here`;
  if (outlook.managed)
    return `${names}: this computer has no sandbox for it${because(outlook)}, and managed policy keeps plugin servers confined.`;
  const why =
    outlook.reason === "manifest"
      ? "the plugin asks to run without limits"
      : `this computer has no sandbox for it${because(outlook)}`;
  return `${names} until you allow it: ${why}. To allow it, with your full access: omega plugins enable ${plugin.id} --unconfined`;
}

const because = (outlook: PluginServerOutlook): string =>
  outlook.cause === undefined ? "" : ` (${outlook.cause})`;

/** One line on how a server runs now. `answered`: the user said No to running it without limits. `asked`: somebody is there to answer. */
export function sandboxNowLine(
  outlook: PluginServerOutlook,
  network: readonly string[],
  answered: boolean,
  asked = true,
): string {
  if (outlook.runs === "confined")
    return `confined · ${network.length > 0 ? `network only to ${maskForDisplay(network.join(", "))}` : "no network"}`;
  if (outlook.approvedEarlier)
    return "none: it runs as before, with your full access, because an earlier version of Omega approved it";
  if (outlook.reason === "script")
    return "none: it runs without limits, with your full access, because a script added it with --yes";
  const asks = outlook.reason === "manifest";
  if (outlook.runs === "without-limits")
    return `none: it runs without limits, with your full access, because you allowed it${asks ? "" : ` where this computer cannot limit it${because(outlook)}`}`;
  const why = asks
    ? "asks to run without limits (confine: false), with your full access"
    : `none on this computer${because(outlook)}, so it would run without limits, with your full access`;
  if (outlook.managed)
    return `none on this computer${because(outlook)}, and managed policy keeps plugin servers confined - it does not start here`;
  return `${why} - ${answered ? "you said No, so it does not start" : asked ? "Omega asks you before it first starts" : "it does not start until you allow it"}`;
}

/** What `omega plugins enable <id> --unconfined` changed, true for this computer as it is now. */
export async function allowedWithoutLimitsLine(
  outlooks: ReadonlyMap<string, PluginServerOutlook>,
  plugin: InstalledOmegaPlugin,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const all = [...outlooks];
  if (all.length === 0) return "It has no local server, so this changes nothing.";
  if (all[0]![1].approvedEarlier)
    return `This changes nothing for now: an earlier version of Omega approved it, so it runs without the sandbox already. ${await sandboxAdvice(plugin, env)}`;
  if (all[0]![1].managed)
    return "This changes nothing: managed policy keeps plugin servers confined.";
  if (all.every(([, { reason }]) => reason === "script"))
    return "This changes nothing for now: a script added it, so its servers run without limits already.";
  const without = all.filter(([, { runs }]) => runs === "without-limits");
  const later = "A changed or moved plugin is asked about again.";
  if (without.length === 0)
    return `This changes nothing for now: this computer can limit its servers, so they stay in the sandbox. They run without limits, with your full access, only where that is not so. ${later}`;
  const causes = [
    ...new Set(without.flatMap(([, { cause }]) => (cause === undefined ? [] : [cause]))),
  ];
  const which =
    without.length === all.length
      ? "Its servers run"
      : `${without.map(([name]) => name).join(", ")} ${without.length === 1 ? "runs" : "run"}`;
  return `${which} without limits from the next start, with your full access${causes.length === 0 ? "" : `, because this computer cannot limit them (${causes.join("; ")})`}. ${later}`;
}
