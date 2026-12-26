/** What stands behind `/team` (pure): a word about the team that is there, or a job for a new one. */
import {
  CHAT_COMMAND_TURN_EFFECT_LABELS,
  CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS,
} from "../command-discovery-metadata.js";

export type TeamWord = "show" | "stop" | "help" | "close";

/** These words alone are never a job; with more behind them (`list the TODOs in src`) they can be one. */
const TEAM_WORDS: ReadonlyMap<string, TeamWord> = new Map(
  (
    [
      ["show", ["", "show", "status", "list", "open", "view", "board", "who", "state", "on"]],
      ["help", ["help", "?", "-h", "--help", "usage"]],
      ["close", ["close", "hide", "off", "exit"]],
      ["stop", ["stop", "cancel", "end", "kill", "abort", "quit"]],
    ] as const
  ).flatMap(([word, typed]) => typed.map((one) => [one, word] as const)),
);
/** `stop them all now` stops the helpers; `stop the leak in src/mail.ts` is a job. */
const WHOM_TO_STOP =
  /\s+(?:all|them|it|everybody|everyone|everything|(?:all |the |all the )?(?:team|helpers|agents)|now|please)\b/gu;

export function teamWordOf(typed: string): TeamWord | undefined {
  const words = typed
    .toLowerCase()
    .replace(/[\s.!]+$/u, "")
    .trim();
  const known = TEAM_WORDS.get(words);
  if (known !== undefined) return known;
  const bare = words.replace(WHOM_TO_STOP, "");
  return TEAM_WORDS.get(bare) === "stop" ? "stop" : undefined;
}

/** What Enter does with the words that stand behind `/team` now. */
const ENTER_DOES: Readonly<Record<TeamWord | "job", string>> = {
  show: "Enter opens the board",
  help: "Enter says how to get a team",
  close: "Enter only says that the board is closed",
  stop: "Enter asks whether all helpers stop",
  job: "Enter asks Omega for a team",
};

/** The help at the input line for `/team`, with what Enter does with `typed`: only a job goes to the model. */
export function teamHint<Entry extends object>(entry: Entry, typed: string): Entry {
  const word = teamWordOf(typed);
  return {
    ...entry,
    enter: ENTER_DOES[word ?? "job"],
    ...(word === undefined
      ? {
          turnEffect: "model-turn",
          effectLabel: CHAT_COMMAND_TURN_EFFECT_LABELS["model-turn"],
          safetyLabel: CHAT_COMMAND_TURN_EFFECT_SAFETY_LABELS["model-turn"],
        }
      : {}),
  };
}
