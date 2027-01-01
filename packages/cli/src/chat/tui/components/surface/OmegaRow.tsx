/**
 * What Omega does and says in one turn begins with its star, in the row of its first words: `✦ The checkout is slow because …`. The star
 * stands two columns before the words, so every row below it begins under the first word, and it takes no row of its own.
 */
import { Box, Text } from "ink";
import type { ReactNode } from "react";
import type { LineRow } from "../../drawn-text.js";
import type { WithTheme } from "../../types.js";
import { OMEGA_STAR } from "./marks.js";
import { usePlace } from "./place.js";
import { SIGN_BEFORE } from "./Row.js";
import { toneColour, type Tone } from "./Words.js";

/** The star is no word of the answer: who copies the row gets the words alone. */
const NOT_COPIED: LineRow = { notCopied: true };

export interface OmegaRowProps extends WithTheme {
  readonly columns?: number | undefined;
  readonly tone?: Tone;
  /** False while Omega works: then its star is beside the live row, and there is one of it. */
  readonly hasStar?: boolean;
}

/** The star alone, beside the row that comes next. A window without a column before the words shows none. */
export function OmegaRow({ theme, columns, tone = "accent", hasStar = true }: OmegaRowProps) {
  const { left, pad } = usePlace(columns);
  if (!hasStar || pad < SIGN_BEFORE) return null;
  return (
    <Box position="absolute" marginLeft={left + pad - SIGN_BEFORE} width={1} {...NOT_COPIED}>
      <Text wrap="truncate-end" color={toneColour(theme, tone, undefined)}>
        {OMEGA_STAR}
      </Text>
    </Box>
  );
}

/** The rows that {@link OmegaPart} adds to what stands in it: none. */
export const omegaRows = (_columns: number, _isApart = false): number => 0;

/** What Omega does and says in one turn, or its first piece, with the star beside its first row. */
export function OmegaPart({
  isApart: _isApart = false,
  children,
  ...row
}: OmegaRowProps & {
  /** It begins with a surface, which covers the star: the surface says itself where it begins. */
  readonly isApart?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <OmegaRow {...row} />
      {children}
    </Box>
  );
}
