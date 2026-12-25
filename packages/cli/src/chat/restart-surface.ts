/**
 * `/restart`: start Omega again in this terminal, on the same chat. It is how an open chat moves to a version that was
 * installed meanwhile (update-watch.ts says when there is one), and it works without one too.
 *
 * It uses the `/cd` hand-off (chat-relaunch.ts) in the same folder: the chat is saved, the surface closes, and `omega chat`
 * runs again on the same session with this process's own entry file, which the update replaced. The provider, the model
 * and what the person set in the chat go along. Full access goes along only when the chat was started with it.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { chatAttachmentArguments, chatPromptArgument } from "../chat-command/launch-args.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { ownProfileEnvironment } from "./cd-profile.js";
import { knownRoute, type CdRoute } from "./cd-provider.js";
import { argsWithFullPaths, argsWithSettings, type ChatSettingsNow } from "./cd-settings.js";
import type { CdSlashCommandInput } from "./cd-surface.js";
import { requestChatRelaunch } from "./chat-relaunch.js";
import { keptBackendOf } from "./kept-backend.js";
import { launchRequestsFullAccess } from "./operator-state.js";
import { writeOut } from "./utils.js";

/** Launch flags a restart sets again itself; each takes a value. */
const REPLACED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--workspace",
  "--worktree",
  "--from",
  "--branch",
  "--session",
]);
/** Switches that belong to the first start only. */
const FIRST_START_FLAGS: ReadonlySet<string> = new Set([
  "--continue", // its title is only ever `--continue=<title>`
  "--onboarding",
  "--getstarted",
]);

export interface RestartSlashCommandInput
  extends Pick<
    CdSlashCommandInput,
    | "io"
    | "json"
    | "isTty"
    | "workspaceRoot"
    | "launchArgs"
    | "getRoute"
    | "getSettings"
    | "getSessionId"
    | "getHistory"
    | "env"
  > {
  /** Whether Omega picks the model of each turn. */
  readonly autoModel?: () => boolean;
  readonly persistCurrent: () => Promise<{ readonly saved: boolean; readonly warning?: string }>;
  /** What works beside the chat now and ends with this process. */
  readonly running?: () => RunningBeside;
  /** Ends the running commands: this process stays in the background of the new chat, so they would go on unseen. */
  readonly endCommands?: () => Promise<void>;
  /** The file this process was started with; a test names its own. */
  readonly entry?: () => string | undefined;
}

/** The ids of what works beside the chat. */
export interface RunningBeside {
  readonly agents: readonly string[];
  readonly commands: readonly string[];
}

/** What a restart would end, or undefined when nothing runs. */
export function stillRunningLine(running: RunningBeside): string | undefined {
  const [agents, commands] = [running.agents.length, running.commands.length];
  if (agents + commands === 0) return undefined;
  const count = (many: number, one: string): string[] =>
    many === 0 ? [] : [`${many} ${one}${many === 1 ? "" : "s"}`];
  const what = [...count(agents, "background agent"), ...count(commands, "command")].join(" and ");
  const [are, them] = agents + commands === 1 ? ["is", "it"] : ["are", "them"];
  return `${what} ${are} still working. Restart ends ${them}. Type /restart again to go on.`;
}

/**
 * The `omega chat` arguments that bring this chat back. `route` is the provider and model in use; without one the launch
 * arguments still name them. The first message and its files are in the chat already, so they are not sent again. Exported
 * for tests.
 */
export function restartArgs(
  launchArgs: readonly string[],
  now: {
    readonly workspace: string;
    readonly sessionId: string;
    readonly route?: Pick<CdRoute, "backend" | "model"> | undefined;
    readonly autoModel?: boolean;
  },
): string[] {
  const named =
    now.autoModel === true
      ? ["--model", "auto"]
      : now.route === undefined
        ? []
        : ["--backend", now.route.backend, "--model", now.route.model];
  // The names only: a value such as `--project openai` is no flag.
  const replaced = new Set([...REPLACED_VALUE_FLAGS, ...named.filter((_, at) => at % 2 === 0)]);
  const typed = chatAttachmentArguments(launchArgs).rest;
  const flags = chatPromptArgument(typed)?.rest ?? typed;
  const out: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const arg = flags[index]!;
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (FIRST_START_FLAGS.has(flag)) continue;
    if (!replaced.has(flag)) {
      out.push(arg);
      continue;
    }
    const next = flags[index + 1];
    if (!arg.includes("=") && next !== undefined && !next.startsWith("--")) index += 1;
  }
  return [...out, ...named, "--workspace", now.workspace, "--session", now.sessionId];
}

export function createRestartSlashCommand<Ctx>(
  input: RestartSlashCommandInput,
): ChatSlashCommand<Ctx> {
  /** The agents and commands of which the person was told that the restart ends them. */
  const told = new Set<string>();
  return {
    name: "/restart",
    summary: "start Omega again on this chat, on the new version when one is installed",
    acceptsArgs: true,
    source: "builtin",
    run: async () => {
      const now = input.running?.() ?? { agents: [], commands: [] };
      // One that started since then was not in the line, so it is said first too.
      const isNew = [...now.agents, ...now.commands].some((id) => !told.has(id));
      const line = input.json || !input.isTty || !isNew ? undefined : stillRunningLine(now);
      for (const id of [...now.agents, ...now.commands]) told.add(id);
      if (line === undefined) await runRestart(input);
      else writeOut(input.io, `  ${line}\n`);
    },
  };
}

async function runRestart(input: RestartSlashCommandInput): Promise<void> {
  const env = input.env ?? input.io.env ?? process.env;
  const stay = (reason: string, human: string): void => {
    const receipt = `${JSON.stringify({ restart: { restarted: false, reason } })}\n`;
    writeOut(input.io, input.json ? receipt : `  Not restarted: ${human}\n`);
  };
  if (input.json || !input.isTty)
    return stay("not-a-terminal", "this chat does not run in a terminal.");
  const entry = input.entry === undefined ? process.argv[1] : input.entry();
  if (entry === undefined || !existsSync(entry))
    return stay(
      "no-command",
      "Omega could not find its own file any more. Close this chat and run omega again.",
    );
  const saved = await input.persistCurrent().catch((error: unknown) => ({
    saved: false,
    ...(error instanceof Error ? { warning: error.message } : {}),
  }));
  if (!saved.saved && input.getHistory().some(({ role }) => role === "user"))
    return stay(
      "not-saved",
      `this chat could not be saved${saved.warning === undefined ? "" : ` (${saved.warning})`}. Nothing has changed.`,
    );

  const workspace = path.resolve(input.workspaceRoot);
  const route = input.getRoute?.();
  const kept = restartArgs(argsWithFullPaths(input.launchArgs, { workspace, cwd: process.cwd() }), {
    workspace,
    sessionId: input.getSessionId(),
    route: route !== undefined && knownRoute(route, workspace, env) ? route : undefined,
    autoModel: input.autoModel?.() === true,
  });
  const settings = input.getSettings?.();
  const next = settings === undefined ? undefined : settingsAfterRestart(settings, kept);
  const args =
    settings === undefined || next === undefined
      ? kept
      : argsWithSettings(kept, settings, next.fullAccess, env);
  await input.endCommands?.().catch(() => undefined);
  const own = ownProfileEnvironment(input.io, env);
  requestChatRelaunch({
    args,
    cwd: process.cwd(),
    ...keptBackendOf(input.launchArgs, args),
    ...(own !== env ? { env: own } : {}),
    ...(next !== undefined ? { carried: next.carried } : {}),
    ...(next !== undefined && next.notes.length > 0 ? { note: next.notes.join("\n  ") } : {}),
  });
  writeOut(input.io, "  Restarting Omega on this chat…\n");
}

/** The same folder and the same rules as before, so everything stays, but for what only this process was allowed. */
function settingsAfterRestart(
  now: ChatSettingsNow,
  args: readonly string[],
): {
  readonly carried: {
    readonly mode?: "default" | "auto-edit" | "plan";
    readonly spentUsd?: number;
  };
  readonly fullAccess: boolean;
  readonly notes: readonly string[];
} {
  const full = now.mode === "full-access";
  const stays = full && now.launchMode === "full-access";
  const mode = now.mode === "full-access" ? "default" : now.mode;
  const notes = [
    ...(full && !stays
      ? [
          "Full access was turned on inside the chat, so it ended with the restart: the chat asks before risky actions. /mode full-access turns it on again.",
        ]
      : []),
    ...(ownField(now, "grants") === true
      ? ["What you allowed for this chat only, and folders you added to it, did not come along."]
      : []),
  ];
  return {
    // Full access is set again by the flag, or by the person's own settings, and by nothing else.
    carried: {
      ...(stays ? {} : { mode }),
      ...(now.spentUsd !== undefined ? { spentUsd: now.spentUsd } : {}),
    },
    fullAccess: stays && launchRequestsFullAccess(args),
    notes,
  };
}
