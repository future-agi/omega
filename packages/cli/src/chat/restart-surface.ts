/**
 * `/restart`: start Omega again in this terminal, on the same chat. It is how an open chat moves to a new version that
 * is ready (update/ready-copy.ts), and it works without one too.
 *
 * It uses the `/cd` hand-off (chat-relaunch.ts): the chat is saved, the surface closes, and then this process is
 * replaced by the install's own `omega` command, which runs whatever version a new start runs. In the full-screen chat
 * the App waits until nothing is running before it sends the command here (tui/use-update-line.ts).
 */
import path from "node:path";
import { installedCommandProblem } from "@omega/studio";
import { chatLaunchFlagTakesValue } from "../chat-command/launch-flag-redirects.js";
import { CHAT_TUI_VALUE_FLAGS } from "../chat-command/tui-routing.js";
import { chatPromptArgument, splitAtPromptText } from "../chat-command/launch-args.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { cliVersion } from "../cli-version.js";
import type { CarriedAutoModel } from "./auto-model-carried.js";
import { requestChatRelaunch } from "./chat-relaunch.js";
import { FULL_ACCESS_LAUNCH_FLAGS, type ChatPermissionMode } from "./operator-state.js";
import { restartValue, writeRestartNote, type RestartMode } from "./restart-note.js";
import type { TranscriptHandOffResult } from "./session-controls.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/** The version this process runs. Read when the chat loads: the file on the disk can change under an open window. */
export const RUNNING_VERSION = cliVersion();

/** Launch flags a restart sets again itself, or that belong to the first launch only. */
const REPLACED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--workspace",
  "--worktree",
  "--session",
  "--trust-directory",
  "--image",
  "--attach",
  "-p",
  "--prompt",
]);
const DROPPED_FLAGS: ReadonlySet<string> = new Set(["--onboarding", "--getstarted"]);

/**
 * The `omega chat` arguments that bring this chat back, from the ones the person typed. A full-access flag stays only
 * while the chat still has full access. Exported for tests.
 */
export function restartArgs(
  typed: readonly string[],
  now: {
    readonly sessionId: string;
    readonly workspace: string;
    readonly fullAccess: boolean;
    readonly profile?: string | undefined;
    readonly route?: { readonly backend: string; readonly model: string } | undefined;
  },
): string[] {
  const out: string[] = [];
  const args = chatPromptArgument(typed)?.rest ?? splitAtPromptText(typed).flags;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const replaced =
      REPLACED_VALUE_FLAGS.has(flag) ||
      flag === "--continue" ||
      (now.profile !== undefined && flag === "--permission-profile") ||
      (now.route !== undefined && (flag === "--backend" || flag === "--model"));
    const next = args[index + 1];
    const value =
      !arg.includes("=") &&
      next !== undefined &&
      !next.startsWith("--") &&
      (replaced || chatLaunchFlagTakesValue(arg, CHAT_TUI_VALUE_FLAGS))
        ? next
        : undefined;
    if (value !== undefined) index += 1;
    if (
      replaced ||
      DROPPED_FLAGS.has(flag) ||
      (!now.fullAccess && FULL_ACCESS_LAUNCH_FLAGS.includes(flag))
    )
      continue;
    out.push(arg, ...(value === undefined ? [] : [value]));
  }
  const route =
    now.route === undefined ? [] : ["--backend", now.route.backend, "--model", now.route.model];
  const profile = now.profile === undefined ? [] : ["--permission-profile", now.profile];
  return [...out, ...route, ...profile, "--workspace", now.workspace, "--session", now.sessionId];
}

/** The arguments the person typed after `omega chat` (bare `omega` opens the same chat). */
export function typedChatArgs(argv: readonly string[] = process.argv.slice(2)): readonly string[] {
  return argv[0] === "chat" ? argv.slice(1) : argv;
}

/** What `/restart --help` answers, instead of restarting. */
export const RESTART_HELP =
  "/restart starts Omega again on this chat, on the new version when one is ready. In the full-screen chat your draft stays: type /restart on an empty line or in front of your text. /restart cancel stops a restart that waits for something to finish.";

export function isRestartHelp(line: string): boolean {
  return /^\/restart\s+(?:--help|-h|help)$/u.test(line.trim());
}

export interface RestartSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly isTty: boolean;
  readonly workspaceRoot: string;
  readonly getSessionId: () => string;
  readonly getMode: () => ChatPermissionMode;
  /** The name of the permission profile in use. */
  readonly getProfile?: () => string | undefined;
  /** The provider and model in use. */
  readonly getRoute: () => { readonly backend: string; readonly model: string } | undefined;
  /** Set while Omega picks the model of each turn. */
  readonly autoModel?: () => CarriedAutoModel | undefined;
  readonly runningTasks: () => number;
  /** What the hard spend cap has counted so far; undefined without a cap. */
  readonly spentUsd?: () => number | undefined;
  /** Saves this chat together with what other windows saved in it since (session-controls.ts). */
  readonly persistCurrent: () => Promise<TranscriptHandOffResult>;
  /** The command a new start of this install runs; a test names its own. */
  readonly startCommand?: (() => string | undefined) | undefined;
  readonly typedArgs?: () => readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

interface ChatRoute {
  readonly backend: string;
  readonly model: string;
}
/** The route this process started with: only another one is named again, so an unchanged chat keeps the typed arguments. */
let launchRoute: ChatRoute | undefined;
/** Full access is kept only when this process started with it: turned on inside the chat, it ends with the chat. */
let launchMode: ChatPermissionMode | undefined;

let startCommand: string | undefined;

/** The command of this install, told by the update watch when the chat opens. */
export function rememberStartCommand(command: string | undefined): void {
  startCommand = command;
}

/** The command of this install (update/new-start.ts). Its code is loaded here only where no update watch runs. */
async function installedCommand(): Promise<string | undefined> {
  if (startCommand !== undefined) return startCommand;
  const [{ newStartCommand }, { detectInstallMethod }] = await Promise.all([
    import("../update/new-start.js"),
    import("../update/update-command.js"),
  ]);
  return newStartCommand(detectInstallMethod());
}

/** Told when the chat opens, before a quick `/model` can move it. A chat that opens with automatic choice has no launch model. */
export function rememberLaunchRoute(route: ChatRoute | undefined, automatic = false): void {
  launchRoute ??= route !== undefined && automatic ? { ...route, model: "auto" } : route;
}

/** Whether the chat moved off the route this process started with. A model that automatic choice took for a turn is no move. */
export const leftLaunchRoute = (route: ChatRoute, automatic = false): boolean =>
  route.backend !== launchRoute?.backend || (!automatic && route.model !== launchRoute.model);

export function createRestartSlashCommand<Ctx>(
  input: RestartSlashCommandInput,
): ChatSlashCommand<Ctx> {
  rememberLaunchRoute(input.getRoute(), input.autoModel?.() !== undefined);
  launchMode ??= input.getMode();
  return {
    name: "/restart",
    summary: "start Omega again on this chat, on the new version when one is ready",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      // The full-screen chat handles these itself (tui/use-update-line.ts) and sends `/restart` alone.
      const words = line.trim().slice("/restart".length).trim();
      if (isRestartHelp(line)) writeOut(input.io, `  ${RESTART_HELP}\n`);
      else if (words === "" || input.json || !input.isTty) await runRestart(input);
      else if (words === "cancel")
        writeOut(
          input.io,
          "  Omega was not waiting to restart. Only the full-screen chat waits.\n",
        );
      else
        writeOut(
          input.io,
          "  Not restarted: here the text after /restart would be lost. Send it first, then type /restart alone.\n",
        );
    },
  };
}

async function runRestart(input: RestartSlashCommandInput): Promise<void> {
  const env = input.env ?? input.io.env ?? process.env;
  const stay = (reason: string, human: string): void => {
    writeOut(
      input.io,
      input.json
        ? `${JSON.stringify({ restart: { restarted: false, reason } })}\n`
        : `  Not restarted: ${human}\n`,
    );
  };
  if (input.json || !input.isTty)
    return stay("not-a-terminal", "this chat does not run in a terminal.");
  const tasks = input.runningTasks();
  if (tasks > 0)
    return stay(
      "tasks-running",
      `${tasks === 1 ? "a task is" : `${tasks} tasks are`} still running. Run /restart again when ${tasks === 1 ? "it is" : "they are"} done, or stop ${tasks === 1 ? "it" : "them"} with /cancel-task.`,
    );
  const command =
    input.startCommand !== undefined
      ? input.startCommand()
      : await installedCommand().catch(() => undefined);
  if (command === undefined)
    return stay(
      "no-command",
      "Omega could not find its own command. Close this chat and run omega again.",
    );
  const missing = installedCommandProblem(command);
  if (missing !== undefined)
    return stay("cannot-start", `${missing}. Close this chat and run omega again.`);
  const saved: TranscriptHandOffResult = await input.persistCurrent().catch((error: unknown) => ({
    saved: false,
    ...(error instanceof Error ? { warning: error.message } : {}),
  }));
  const ownChat =
    "type /fork on an empty line and then /restart: this window goes on as a chat of its own.";
  if (!saved.saved && saved.deletedElsewhere === true)
    return stay(
      "changed-elsewhere",
      `another window deleted this chat, and only this window still has it. To keep it, ${ownChat}`,
    );
  if (!saved.saved && saved.changedElsewhere === true)
    return stay(
      "changed-elsewhere",
      `another window removed or summarized messages that this window still shows. To keep both, ${ownChat} To use the saved chat instead, close this window and open the chat again.`,
    );
  if (!saved.saved)
    return stay(
      "not-saved",
      `this chat could not be saved${saved.warning === undefined ? "" : ` (${saved.warning})`}. Nothing has changed.`,
    );
  const typed = input.typedArgs?.() ?? typedChatArgs();
  const current = input.getMode();
  const fullAccess = current === "full-access" && launchMode === "full-access";
  const fullAccessEnded = current === "full-access" && !fullAccess;
  const mode = fullAccess ? undefined : fullAccessEnded ? "default" : (current as RestartMode);
  const sessionId = input.getSessionId();
  let name: string;
  try {
    name = writeRestartNote(env, {
      sessionId,
      fromVersion: RUNNING_VERSION,
      ...(fullAccessEnded ? { fullAccessEnded } : {}),
      ...(saved.changedElsewhere === true ? { changedElsewhere: true } : {}),
    });
  } catch (error) {
    return stay(
      "no-note",
      `Omega cannot write to its folder (${(error as NodeJS.ErrnoException).code ?? "failed"}). Nothing has changed.`,
    );
  }
  const active = input.getRoute();
  const autoModel = input.autoModel?.();
  const left = active !== undefined && leftLaunchRoute(active, autoModel !== undefined);
  const route = left ? active : undefined;
  requestChatRelaunch({
    args: restartArgs(typed, {
      sessionId,
      workspace: path.resolve(input.workspaceRoot),
      fullAccess,
      profile: input.getProfile?.(),
      ...(route === undefined ? {} : { route }),
    }),
    cwd: process.cwd(),
    autoModel,
    restart: { command, note: restartValue(name, mode, input.spentUsd?.()) },
  });
  writeOut(input.io, "  Restarting Omega…\n");
}
