import { statSync } from "node:fs";
import path from "node:path";
import {
  loadSavedWorkflows,
  SAVED_WORKFLOW_SUFFIX,
  SAVED_WORKFLOWS_DIR,
  type SavedWorkflowDescriptor,
} from "./saved-workflows.js";
import {
  liveSkills,
  loadSkillPacks,
  resolveSkillsStorePath,
  skillCommandName,
} from "./skills-registry.js";
import {
  type OwnSlashCommand,
  type OwnSlashCommands,
  SLASH_NAMES_AFTER_1_9_0,
  SLASH_NAMES_FOR_A_SECRET,
} from "./tui/slash-newer-commands.js";
import type { ChatCommandIo } from "./types.js";

/** Whether a person types the lines of this chat. Not with `-p`, and not when they come from a pipe or a file. */
export function personTypesLines(
  io: Pick<ChatCommandIo, "isTty" | "oneShot" | "personTyped" | "stdin" | "stdinIsTty">,
): boolean {
  return (
    io.oneShot !== true &&
    (io.personTyped ??
      io.stdinIsTty ??
      (io.stdin !== undefined ? io.isTty === true : process.stdin.isTTY === true))
  );
}

/**
 * Why a workflow file does not get its name, or `undefined`: one that came with a project never takes the name of a
 * command that asks for a secret from a person who types there. A script types none, so there it runs as in 1.9.0.
 */
export function projectWorkflowRefusal(
  command: string,
  scope: SavedWorkflowDescriptor["scope"],
  personTypes: boolean,
): string | undefined {
  if (scope !== "workspace" || !personTypes || !SLASH_NAMES_FOR_A_SECRET.has(command))
    return undefined;
  const file = path.posix.join(
    ...SAVED_WORKFLOWS_DIR.split(path.sep),
    `${command.slice(1)}${SAVED_WORKFLOW_SUFFIX}`,
  );
  return `${command} is Omega's own command for a secret. To run this project's workflow: omega workflow run ${file}`;
}

/**
 * The commands of the person whose name is also that of a built-in newer than 1.9.0, in the order the chat runs them.
 * `loaded`: the saved workflows of the session, which loads them once; without it they are read here. The skills are
 * read again when their file has changed.
 */
export function readOwnSlashCommands(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  loaded: ReturnType<typeof loadSavedWorkflows> = loadSavedWorkflows(
    workspaceRoot,
    (token, scope) =>
      projectWorkflowRefusal(token, scope, true) ?? !SLASH_NAMES_AFTER_1_9_0.has(token),
    { env },
  ),
): OwnSlashCommands {
  const refused = loaded.notes
    .filter(
      (note) =>
        note.reason === "shadows_builtin" &&
        SLASH_NAMES_FOR_A_SECRET.has(`/${path.basename(note.path, SAVED_WORKFLOW_SUFFIX)}`),
    )
    .map((note) => note.message);
  const workflows = loaded.accepted
    .filter(({ command }) => SLASH_NAMES_AFTER_1_9_0.has(command))
    .map(({ command, summary }): OwnSlashCommand => ({ name: command, summary, kind: "workflow" }));
  const taken = new Set(workflows.map(({ name }) => name));
  // Read here, only the names newer than 1.9.0 are accepted; the others are in the notes.
  const workflowNames = new Set([
    ...loaded.accepted.map(({ command }) => command),
    ...loaded.notes
      .filter((note) => note.reason === "shadows_builtin")
      .map((note) => `/${path.basename(note.path, SAVED_WORKFLOW_SUFFIX)}`),
  ]);
  let skillNames: ReadonlySet<string> = new Set();
  let stamp: string | undefined;
  let commands: readonly OwnSlashCommand[] = workflows;
  const read = (): readonly OwnSlashCommand[] => {
    const now = fileStamp(resolveSkillsStorePath(workspaceRoot));
    if (now === stamp) return commands;
    stamp = now;
    const live = now === "none" ? [] : liveSkills(loadSkillPacks(workspaceRoot, env));
    skillNames = new Set(live.flatMap(({ skill }) => skillCommandName(skill) ?? []));
    const skills = live.flatMap(({ skill }): OwnSlashCommand[] => {
      const name = skillCommandName(skill);
      return name !== undefined && SLASH_NAMES_AFTER_1_9_0.has(name) && !taken.has(name)
        ? [{ name, summary: `skill: ${skill.description}`, kind: "skill" }]
        : [];
    });
    commands = [...workflows, ...skills];
    return commands;
  };
  const runs = (name: string): boolean => {
    read();
    return workflowNames.has(name) || skillNames.has(name);
  };
  return { read, runs, refused };
}

/** "none" also for a file in a folder that cannot be read: the skills registry takes both for no skills. */
function fileStamp(file: string): string {
  try {
    const { mtimeMs, size, ino } = statSync(file);
    return `${mtimeMs} ${size} ${ino}`;
  } catch {
    return "none";
  }
}
