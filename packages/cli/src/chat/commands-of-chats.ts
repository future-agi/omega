/**
 * `shell_output`, `shell_kill` and `shell_input` for the model of now. A command that a chat started runs on in the window after /new, and its line
 * and its output are words of that chat: where they may not go (words-of-chats.ts), the command is not listed and its id names
 * nothing. The person sees it and stops it as before.
 */
import { ownField } from "../own-fields.js";
import type { WordsOfChats } from "./words-of-chats.js";

interface Command {
  readonly jobId: string;
}
interface Tool {
  readonly name: string;
  readonly execute: (input: never, context: never) => unknown;
}

/** An id of no command: core then says that there is none. */
const OF_ANOTHER_CHAT = "of_another_chat";

export function toolsForCommandsOfChats<T extends Tool>(
  tools: readonly T[],
  commands: () => readonly Command[],
  words: Pick<WordsOfChats, "ofWindow">,
): readonly T[] {
  const mayRead = words.ofWindow(commands, ({ jobId }) => jobId);
  const isHidden = (jobId: unknown): boolean =>
    commands().some((one) => one.jobId === jobId && !mayRead(one));
  return tools.map((tool) => {
    if (!/^shell_(?:output|kill|input)$/u.test(tool.name)) return tool;
    const execute = async (input: object, context: never): Promise<unknown> => {
      const isAsked = isHidden(ownField(input, "jobId"));
      const said = isAsked ? { ...input, jobId: OF_ANOTHER_CHAT } : input;
      const result = await tool.execute(said as never, context);
      if (result === null || typeof result !== "object") return result;
      const jobs = ownField(result, "jobs");
      return Array.isArray(jobs)
        ? { ...result, jobs: jobs.filter((job: Command) => !isHidden(ownField(job, "jobId"))) }
        : result;
    };
    return { ...tool, execute };
  });
}
