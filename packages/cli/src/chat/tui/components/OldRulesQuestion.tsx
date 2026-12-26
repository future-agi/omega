import type { OldRule } from "../../old-rules.js";
import type { WithTheme } from "../types.js";
import { ChoiceScreen } from "./ChoiceScreen.js";

/** How many are shown whole; the rest is a number, and `/memory` has them all. */
const SHOWN = 6;

/**
 * Asked once in a project: what was saved before there were rules, and is one. "Not now" is marked, because nobody knows any more whether the
 * person said it or Omega wrote it down by itself.
 */
export function OldRulesQuestion({
  theme,
  found,
  columns,
  onAnswer,
  onText,
}: WithTheme & {
  readonly found: readonly OldRule[];
  readonly columns: number;
  readonly onAnswer: (follow: boolean) => void;
  /** The question comes by itself, so somebody can have begun to type. */
  readonly onText: (text: string, isPaste: boolean) => void;
}) {
  const more = found.length - SHOWN;
  return (
    <ChoiceScreen
      theme={theme}
      columns={columns}
      title={
        found.length === 1
          ? "Omega kept this, but followed it only now and then. Follow it in every message?"
          : "Omega kept these, but followed them only now and then. Follow them in every message?"
      }
      notes={[
        ...found
          .slice(0, SHOWN)
          .map(({ words, everyChat }) => `“${words}”${everyChat ? "" : "  (this project)"}`),
        ...(more > 0 ? [`and ${more} more`] : []),
      ]}
      digits={false}
      lines={[
        { value: false, words: "Not now", more: "/memory has them" },
        { value: true, words: "Yes, from now on" },
      ]}
      onChoose={(follow) => onAnswer(follow)}
      onBack={() => onAnswer(false)}
      onText={onText}
    />
  );
}
