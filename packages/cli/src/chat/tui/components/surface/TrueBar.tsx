/** A thin bar for a true amount and for nothing else: context left, tests done. Never empty while there is something, never full before the end. */
import { Text } from "ink";
import { frameSigns } from "../../../cell-width.js";
import { rolesOf } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { toneColour, type Tone, type Word } from "./Words.js";
import type { Fill } from "./place.js";

/** The bar as words, for a row that is laid out with {@link import("./Row.js").Row}. */
export function barWords({
  theme,
  share,
  cells,
  tone = "muted",
}: WithTheme & {
  /** From 0 to 1. */
  readonly share: number;
  readonly cells: number;
  readonly tone?: Tone;
}): readonly Word[] {
  const amount = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0;
  const near = Math.round(cells * amount);
  const full =
    amount >= 1 ? cells : Math.min(Math.max(near, amount > 0 ? 1 : 0), Math.max(0, cells - 1));
  // Without colours the empty part is drawn with another sign.
  const empty = rolesOf(theme).hasColour ? "─" : "·";
  return [
    { text: frameSigns("━".repeat(full)), tone },
    { text: frameSigns(empty.repeat(cells - full)), tone: "rest" },
  ];
}

export function TrueBar({
  theme,
  share,
  cells,
  tone = "muted",
  on,
}: WithTheme & {
  readonly share: number;
  readonly cells: number;
  readonly tone?: Tone;
  readonly on?: Fill;
}) {
  return (
    <Text>
      {barWords({ theme, share, cells, tone }).map((word, index) => (
        <Text key={index} color={toneColour(theme, word.tone!, on)}>
          {word.text}
        </Text>
      ))}
    </Text>
  );
}
