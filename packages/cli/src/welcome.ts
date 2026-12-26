/** What bare `omega` prints: the two steps to a first chat, or only the second one once a model is saved and has its key. */

import { canLeadAway } from "./chat/far-start.js";
import { sanitizeExternalTerminalText } from "./chat/terminal-text-sanitizer.js";

export interface SavedChatModel {
  readonly backend: string;
  readonly model?: string;
}

/**
 * The saved chat model, or undefined when none is saved, it is the offline demo, `canAnswer` does not confirm its
 * backend, or the settings cannot be read. The names can come from the folder's own settings file, before any trust
 * question, so each is cut to one plain word.
 */
export async function savedChatModel(
  load: (workspaceRoot: string) => Partial<SavedChatModel>,
  workspaceRoot: string,
  canAnswer: (backend: string) => Promise<boolean>,
): Promise<SavedChatModel | undefined> {
  if (canLeadAway(workspaceRoot)) return undefined; // the chat asks about this folder, a page of help does not
  try {
    const saved = load(workspaceRoot);
    const backend = plainWord(saved.backend);
    const model = plainWord(saved.model);
    if (
      saved.backend === undefined ||
      backend === "" ||
      /^(?:echo|local|offline)$/iu.test(backend) ||
      !(await canAnswer(saved.backend))
    ) {
      return undefined;
    }
    return { backend, ...(model !== "" ? { model } : {}) };
  } catch {
    return undefined;
  }
}

function plainWord(value: string | undefined): string {
  return sanitizeExternalTerminalText(value ?? "")
    .trim()
    .split(/\s/u)[0]!
    .slice(0, 80);
}

export function welcomeText(saved?: SavedChatModel): string {
  const steps =
    saved === undefined
      ? `Get chatting in two steps:
  1.  omega setup      connect a model (guided)
  2.  omega chat       start the terminal chat experience
`
      : `Your model is set: ${saved.model === undefined ? saved.backend : `${saved.model} on ${saved.backend}`}

  omega chat                start chatting
  omega chat --continue     go on with your last chat in this folder
  omega setup               connect another model
`;
  return `omega — terminal-first agent framework

${steps}
  omega migrate        bring your setup from Claude Code, Cursor, Codex and others
  omega --help         see all commands
  omega doctor         check your environment
`;
}
