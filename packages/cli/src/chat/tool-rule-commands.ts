/** The commands of a tool call, for the `tools.deny` and `tools.ask` rules of the managed settings and of a permission profile. */
import path from "node:path";
import {
  builtInToolCallName,
  commandsStartedBy,
  commandsWrittenIn,
  planTerminalExecCommand,
  terminalExecSpawnArgv,
  type CommandsForRules,
  type JsonObject,
  type LocalSandbox,
  type ToolAnnotations,
} from "@omega/core";
import type { PermissionProfile } from "./permission-profiles.js";
import {
  evaluateManagedToolPolicy,
  loadManagedSettings,
  type ManagedToolPolicy,
} from "./managed-settings.js";
import { withPlainProgramNames } from "./program-names.js";
import { commandLineFromArgs, stringField } from "./utils.js";

const SHELL_TOOL = "shell";
/** The shell that a line is read for. Which one Omega starts it with changes nothing here. */
const SHELL = "bash";

type Policies = readonly (ManagedToolPolicy | undefined)[];

/** Whether one of them denies or asks. Without such a rule no command line has to be read. */
function denyOrAsk(policies: Policies): boolean {
  return policies.some((policy) => (policy?.deny?.length ?? 0) + (policy?.ask?.length ?? 0) > 0);
}

/** The call as the gate gets it. */
interface Call {
  readonly toolName: string;
  readonly arguments: JsonObject;
  readonly annotations?: ToolAnnotations | undefined;
}

/**
 * Every command that a call starts; undefined where the call runs none, or no rule denies or asks. `sandbox` runs the commands of
 * Omega's own tools and says which variables they get. Which ones a command of another tool gets is not known,
 * nor where the sandbox cannot say (a test double).
 */
export async function commandsOfCall(
  call: Call,
  policies: Policies,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root: string = process.cwd(),
): Promise<CommandsForRules | undefined> {
  if (commandLineFromArgs(call.arguments) === "" || !denyOrAsk(policies)) return undefined;
  return commandsStartedByCall(call, sandbox, root);
}

/** The same for a call that carries a command, whatever the rules say. */
export async function commandsStartedByCall(
  call: Call,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root: string = process.cwd(),
): Promise<CommandsForRules> {
  const line = commandLineFromArgs(call.arguments);
  const command = stringField(call.arguments, "command");
  const words = call.arguments["args"];
  // `terminal_exec` starts a program with its arguments where the text needs no shell. Every other tool gets a line.
  const plan =
    call.toolName === "terminal_exec" && command !== undefined
      ? planTerminalExecCommand(
          command,
          Array.isArray(words)
            ? words.filter((word): word is string => typeof word === "string")
            : [],
        )
      : undefined;
  const stdin = stringField(call.arguments, "stdin");
  return commandsStartedBy({
    argv: plan === undefined ? [SHELL, "-lc", line] : terminalExecSpawnArgv(plan, SHELL),
    ...(plan === undefined ? { line } : plan.kind === "shell" ? { line: plan.line } : {}),
    cwd: path.resolve(root, stringField(call.arguments, "cwd") ?? "."),
    env: builtInToolCallName(call) === undefined ? {} : (sandbox.environmentOf?.({}) ?? {}),
    ...(stdin === undefined ? {} : { stdin }),
  });
}

/** The commands written in the line of a call, where nothing can be waited for. */
export function commandsWrittenInCall(
  line: string,
  policies: Policies,
): CommandsForRules | undefined {
  return line === "" || !denyOrAsk(policies) ? undefined : commandsWrittenIn(line);
}

/** Why the tool rules refuse a command that no tool call carries, or why they ask about it. */
export interface ToolRuleAnswer {
  readonly denied?: string;
  readonly asked?: string;
}

/** What the tool rules say of a `command` that a schedule runs by itself: the same as of a call of the `shell` tool. */
export async function toolRulesForSchedule(
  command: string,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root: string,
  env: Parameters<typeof loadManagedSettings>[0],
  profile: Pick<PermissionProfile, "name" | "tools"> | undefined,
): Promise<ToolRuleAnswer> {
  const { failClosed, settings } = loadManagedSettings(env);
  if (failClosed === true) return { denied: "the managed settings could not be read" };
  const read = denyOrAsk([settings.tools, profile?.tools])
    ? await commandsStartedBy({
        argv: ["sh", "-c", command],
        line: command,
        cwd: root,
        env: sandbox.environmentOf?.({}) ?? {},
      })
    : undefined;
  const of = (policy: ManagedToolPolicy | undefined) =>
    evaluateManagedToolPolicy(policy, SHELL_TOOL, command, withPlainProgramNames(command), read);
  const managed = of(settings.tools);
  if (managed.decision === "deny")
    return { denied: `Blocked by managed settings: ${managed.reason}` };
  const own = of(profile?.tools);
  if (own.decision === "deny")
    return { denied: `Blocked by permission profile "${profile!.name}"` };
  const asked = [managed, own].find(({ decision }) => decision === "ask");
  return asked?.decision === "ask" ? { asked: asked.reason } : {};
}
