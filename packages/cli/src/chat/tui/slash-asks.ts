/**
 * What to type behind a command that cannot do anything alone. It stands under the command while the message box holds it, in place of its
 * form (`<path...>`), which `/help <command>` still shows.
 */
import { slashCommandArgumentHint } from "./slash-command-preview.js";

const ASKS: Readonly<Record<string, string>> = {
  "/add": "Type the name of a file or a folder, then Enter.",
  "/architect": "Type what has to be designed, then Enter.",
  "/ask": "Type your question, then Enter.",
  "/audit": "Type the id of the fact, then Enter. /memory shows the ids.",
  "/background": "Type what the agent should do, then Enter.",
  "/branch": "Type a name for the branch, then Enter.",
  "/btw": "Type your question, then Enter. The answer comes beside the chat.",
  "/bug": "Type what went wrong, then Enter. Nothing is sent from here.",
  "/build": "Type what the agent should be able to do, then Enter.",
  "/cancel-task": "Type the id of the task, such as bg-1, then Enter. /tasks shows them.",
  "/cd": "Type the name of the folder, then Enter.",
  "/code": "Type what should be built or changed, then Enter.",
  "/continue-task": "Type the id of the task, such as bg-1, and your message, then Enter.",
  "/correct": "Type the rule, then Enter. For example: tests go into the test folder.",
  "/deep-research": "Type your question, then Enter.",
  "/delegate": "Type researcher or coder and what to do, then Enter.",
  "/drop": "Type the name of the file, or all, then Enter.",
  "/eval": "Type contains, exact or regex and the text to look for, then Enter.",
  "/feedback": "Type what you think, then Enter. Nothing is sent from here.",
  "/forget": "Type what Omega should forget, then Enter. It asks before it does.",
  "/git": "Type the rest of the git command, then Enter. For example: status.",
  "/goal": "Type the goal, or clear to end it, then Enter.",
  "/load": "Type the name of the file, then Enter.",
  "/mention": "Type the name of the file, then Enter.",
  "/merge-task": "Type the id of the task, such as bg-1, then Enter. /tasks shows them.",
  "/offload": "Type the task, then Enter. It only waits in a list: nothing runs it yet.",
  "/output-style": "Type how the answers should look, or default, then Enter.",
  "/personality": "Type how Omega should sound, or default, then Enter.",
  "/plan": "Type what you want to reach, then Enter.",
  "/read-only": "Type the name of the file, then Enter.",
  "/remember": "Type what Omega should remember, then Enter.",
  "/resume-task": "Type the id of the task, such as bg-1, then Enter. /tasks shows them.",
  "/rollback": "Type the id of the rule, then Enter. /learned shows the ids.",
  "/run": "Type the command, then Enter.",
  "/sandbox-add-read-dir": "Type the name of the folder, then Enter.",
  "/save": "Type a name for the file, then Enter.",
  "/schedule": "Type when and what, then Enter. For example: in 30m run the tests.",
  "/secret": "Type the name of the variable, then Enter. Its value is asked for next.",
  "/side": "Type the note, then Enter.",
  "/society-config": "Type depth or agents and a number, then Enter.",
  "/task": "Type the id of the task, such as bg-1, then Enter. /tasks shows them.",
  "/workflow-approve": "Type the id of the task, such as bg-1, then Enter. /tasks shows them.",
};

interface Asking {
  readonly name: string;
  readonly usage?: string;
  readonly source?: string;
  readonly builtinName?: string;
}

/** The line under the command: what to type, or its form where no sentence says it. */
export function slashAsks(entry: Asking): string | undefined {
  const isOurs = entry.source === undefined || entry.source === "builtin";
  const words = isOurs ? ASKS[(entry.builtinName ?? entry.name).toLowerCase()] : undefined;
  if (words !== undefined) return words;
  const form = slashCommandArgumentHint(entry);
  return form === undefined ? undefined : `${entry.name} ${form}`;
}

/** The commands with a sentence here, for the test that none is missing. */
export const SLASH_ASKS_NAMES: readonly string[] = Object.keys(ASKS);

/**
 * What a `/btw` line asks beside the chat; "" for the bare command, which opens the panel again. Undefined for every other line, and for one
 * with `--json`: its receipt goes into the chat, as in line mode.
 */
export function sideQuestionIn(line: string): string | undefined {
  const question = /^\/btw(?:\s+([^]*))?$/iu.exec(line.trim())?.[1]?.trim();
  if (question === undefined) return /^\/btw$/iu.test(line.trim()) ? "" : undefined;
  return /(?:^|\s)--json(?:\s|$)/u.test(question) ? undefined : question;
}
