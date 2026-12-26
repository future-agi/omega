/**
 * Which lines Up offers in an empty message box: first what the person wrote in this chat, then the commands of this chat, then
 * what they wrote in earlier chats. A command of an earlier chat is never offered: `/exit` is the last line of nearly every
 * chat, and nobody wants it back as the first one of the next. Ctrl+R still finds every line.
 */
export interface UpLines {
  /** The newest line stands last, as in the history. */
  readonly lines: readonly string[];
  /** The place that a line of `lines` has in the history. */
  readonly places: readonly number[];
}

/** `/model gpt`, and the words that do what a command does. A path such as `/home/me/a.txt` is no command. */
const COMMAND = /^\/[\w?][\w:-]*(?=\s|$)/u;
const PLAIN_WORD = /^(?:exit|quit|help)$/iu;
const isCommand = (line: string): boolean => {
  const words = line.trim();
  return COMMAND.test(words) || PLAIN_WORD.test(words);
};

/** `older`: so many lines at the beginning of the history are from earlier chats. */
export function upLines(history: readonly string[], older: number): UpLines {
  const [before, commands, own]: [number[], number[], number[]] = [[], [], []];
  history.forEach((line, at) => {
    if (isCommand(line)) {
      if (at >= older) commands.push(at);
    } else (at < older ? before : own).push(at);
  });
  const places = [...before, ...commands, ...own];
  return { lines: places.map((at) => history[at]!), places };
}
