/**
 * What Omega may do without asking: `/permissions`, `/mode`, and Enter on the level in the rows at the bottom. One line for each level, the
 * one of now marked, and what was allowed so far. Full access is asked once more, with "No" marked.
 */
import { Box, Text } from "ink";
import { levelWords } from "../bottom-rows.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";
import { ChoiceHint, markOf } from "./choice-hint.js";
import { modelPickerAction } from "./ModelPicker.js";

export type PermissionLevel = "default" | "auto-edit" | "plan" | "full-access";
const LEVELS: readonly PermissionLevel[] = ["default", "auto-edit", "plan", "full-access"];
/** Beside the name of a level, which is the one that stands at the bottom of the screen. */
const MEANS: Readonly<Record<PermissionLevel, string>> = {
  default: "before edits and most commands",
  "auto-edit": "asks before most commands",
  plan: "changes nothing",
  "full-access": "changes files and runs commands",
};

export interface PermissionPickerProps extends WithTheme {
  /** The level of now; undefined while the chat still starts. */
  readonly current?: string | undefined;
  /** All edits were allowed for this chat: then "asks first" is not true, and choosing it takes that yes back. */
  readonly editsAllowed?: boolean | undefined;
  readonly onLevel: (level: PermissionLevel) => void;
  /** Shows what was allowed so far. */
  readonly onAllowed: () => void;
  readonly onCancel: () => void;
}

const startsWithCapital = (words: string): string =>
  `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`;

export function PermissionPicker({
  theme,
  current,
  editsAllowed = false,
  onLevel,
  onAllowed,
  onCancel,
}: PermissionPickerProps) {
  const now = LEVELS.indexOf(current as PermissionLevel);
  const editsAnyway = editsAllowed && current === "default";
  const [sel, setSel, liveSel] = useLiveState(Math.max(0, now));
  const [asksForFull, setAsksForFull, liveAsksForFull] = useLiveState(false);

  usePickerInput((ch, key, pasted) => {
    if (pasted) return undefined;
    if (liveAsksForFull() && /^\d$/u.test(ch)) return "drop"; // full access is taken with the arrows and Enter only
    const rows = liveAsksForFull() ? 2 : LEVELS.length + 1;
    const action = modelPickerAction(ch, key, liveSel(), rows);
    if (action.kind === "move") setSel(liveSel() + action.delta);
    else if (action.kind === "cancel") {
      if (!liveAsksForFull()) {
        onCancel();
        return "closed";
      }
      setAsksForFull(false);
      setSel(LEVELS.indexOf("full-access"));
    } else if (action.kind === "select") {
      if (liveAsksForFull()) {
        if (action.index === 0) onCancel();
        else onLevel("full-access");
        return "closed";
      }
      const level = LEVELS[action.index];
      if (level === undefined) onAllowed();
      else if (level === current && !editsAnyway) onCancel();
      else if (level === "full-access") {
        setAsksForFull(true);
        setSel(0);
        return "drop"; // an Enter in the same read came before the question was on the screen
      } else onLevel(level);
      return "closed";
    } else if (ch.length > 0) return "drop"; // typed text, and the Enter that ends it, is not for this list
    return undefined;
  });

  const lines: readonly (readonly [words: string, more: string])[] = asksForFull
    ? [
        ["No", ""],
        ["Yes, turn it on", ""],
      ]
    : [
        ...LEVELS.map((level) => [startsWithCapital(levelWords(level)), MEANS[level]] as const),
        ["What I allowed so far", ""],
      ];
  const width = Math.max(...lines.map(([words]) => words.length));
  return (
    <Box flexDirection="column" paddingX={1} marginTop={1}>
      <Text color={theme.text} bold>
        {asksForFull
          ? "Omega then changes files and runs commands and rarely asks. Turn it on?"
          : "What may Omega do without asking?"}
      </Text>
      {editsAnyway && !asksForFull ? (
        <Text color={theme.muted}>
          {
            "Now: asks before commands. You allowed all edits in this chat; “Asks first” takes that back."
          }
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {lines.map(([words, more], index) => (
          <Text key={words} wrap="truncate-end">
            <Text color={theme.accentBright}>{markOf(index === sel)}</Text>
            <Text color={theme.text} bold={index === sel}>
              {more === "" ? words : words.padEnd(width)}
            </Text>
            <Text
              color={theme.muted}
            >{`${more === "" ? "" : `  ${more}`}${!asksForFull && index === now && !editsAnyway ? " · now" : ""}`}</Text>
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <ChoiceHint theme={theme} />
      </Box>
    </Box>
  );
}
