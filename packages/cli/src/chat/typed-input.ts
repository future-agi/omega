/**
 * Text that the model types into a running command (`shell_input`). A shell runs what it is sent, the text can come in pieces, and a
 * program such as `python3` gives it a meaning of its own. No rule that names a command can be held against it, so where such a rule or
 * check is in force nothing is typed at all, and everywhere else the person is asked about each text, at every permission level.
 */
import {
  type ContentPart,
  type OmegaRuntimeRunOptions,
  RUN_SHELL_JOBS,
  type RunShellJobs,
  type ToolDefinition,
} from "@omega/core";
import { ownField, regExpTest } from "../own-fields.js";
import { loadWorkspaceLifecycleHooks, matchesHookPattern } from "./lifecycle-hooks.js";
import { evaluateManagedToolPolicy, loadManagedSettings } from "./managed-settings.js";
import type { ChatCommandIo } from "./types.js";

/** The tools that run a command line. */
const RUN_LINES = ["shell", "terminal_exec"];
/** A rule with a part for a line, a file or a page, or with a wildcard. The bare name of another tool says nothing about commands. */
const SAYS_MORE_THAN_A_NAME = /[*:\s(]/u;
const INSTEAD = "Run it as a command of its own with shell, which can be checked.";

/** Why nothing may be typed into a running command here; undefined where a person may allow it. Read again for each text. */
export function whyNothingIsTyped(
  io: Pick<ChatCommandIo, "env" | "getPermissionProfile">,
  workspaceRoot: string,
): string | undefined {
  const env = io.env ?? process.env;
  if (loadManagedSettings(env).active)
    return `Not typed: your company's settings are in force here, and Omega cannot check typed text against them. ${INSTEAD}`;
  const profile = io.getPermissionProfile?.();
  const deny = profile?.tools?.deny ?? [];
  const closesLines =
    deny.some((rule) => regExpTest(SAYS_MORE_THAN_A_NAME, rule.trim())) ||
    RUN_LINES.some((tool) => evaluateManagedToolPolicy({ deny }, tool).decision === "deny");
  if (closesLines)
    return `Not typed: permission profile "${profile!.name}" forbids some commands, and Omega cannot check typed text against that. ${INSTEAD}`;
  const hooks = loadWorkspaceLifecycleHooks({ workspaceRoot, env }).hooksByEvent?.get("PreToolUse");
  const isWatched = hooks?.some(
    ({ enabled, matchers }) =>
      enabled && RUN_LINES.some((tool) => matchesHookPattern(matchers, tool)),
  );
  return isWatched === true
    ? `Not typed: a hook checks each command before it runs here, and it does not see typed text. ${INSTEAD}`
    : undefined;
}

/**
 * `tool`, which starts a job that takes input, or types into one, only in a run of the chat itself: `jobs` is the table of the chat's
 * commands. Helpers get the same tools with a table of their own, and nobody sees what they would type.
 */
export function typesOnlyInto(tool: ToolDefinition, jobs: RunShellJobs): ToolDefinition {
  if (tool.name !== "shell" && tool.name !== "shell_input") return tool;
  const execute: ToolDefinition["execute"] = async (input, context) => {
    const takesInput =
      tool.name === "shell_input" ||
      (ownField(input, "background") === true &&
        (ownField(input, "tty") === true || typeof ownField(input, "stdin") === "string"));
    if (takesInput && (context as { [RUN_SHELL_JOBS]?: unknown })[RUN_SHELL_JOBS] !== jobs)
      throw new Error(
        "Only the chat itself types into running commands: a helper's background job reads no input. Run the command without background and give it all its stdin.",
      );
    return await tool.execute(input, context);
  };
  // What core notes on the tool's own function holds for this one too.
  for (const key of Object.getOwnPropertySymbols(tool.execute))
    Object.defineProperty(execute, key, Object.getOwnPropertyDescriptor(tool.execute, key)!);
  return { ...tool, execute };
}

/**
 * The run option by which the automatic memory of the user's message holds what the person typed, not the facts or file
 * bodies the chat put into the turn with it (core `OmegaRuntimeRunOptions.typedInput`). None when nothing was typed, or
 * when the turn does not hold the typed text (a repair attempt asks with words of its own): then the turn is stored.
 */
export function typedInputOption(
  input: string | readonly ContentPart[],
  typed: string,
): Pick<OmegaRuntimeRunOptions, "typedInput"> {
  if (typed.trim().length === 0) return {};
  const texts =
    typeof input === "string"
      ? [input]
      : input.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return texts.some((text) => text.includes(typed)) ? { typedInput: typed } : {};
}
