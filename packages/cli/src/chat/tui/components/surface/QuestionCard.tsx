/**
 * What a question of Omega stands on: its title as the head, and everything else below it, on one surface with half a row of air above and
 * below at every height of the window. Beside the title stands the star in amber: it is the person's turn. Where no surface can be drawn a
 * thin frame goes round both. Every question takes its form from here, so all of them look the same.
 */
import { Box, useStdout } from "ink";
import type { ReactNode } from "react";
import type { WithTheme } from "../../types.js";
import { isLowWindow } from "../../page.js";
import { rolesOf } from "../../theme.js";
import { RaisedRow } from "./RaisedRow.js";
import { Surface } from "./Surface.js";
import type { Wording } from "./Words.js";

/**
 * The rows that the card adds to its head and its words where it is not tight: its two edges, or the frame, and below the title an empty
 * row, where a window of so many rows has them. Whoever plans the rows of a question counts them from here: a row too many takes one of the
 * text away that a person has to read before the yes counts.
 */
export const airOfQuestion = (hasSurfaces: boolean, rows: number | undefined): 2 | 3 =>
  hasSurfaces && !isLowWindow(rows) ? 3 : 2;

/** The answers of a question, as {@link import("./MarkedRow.js").MarkedRow}s or {@link import("./ChoiceRow.js").ChoiceRow}s. */
export function Answers({ children }: WithTheme & { readonly children?: ReactNode }) {
  return <>{children}</>;
}

export function QuestionCard({
  theme,
  columns,
  head,
  note,
  isTight = false,
  rows: ofWindow,
  hasFrame = !isTight,
  children,
}: WithTheme & {
  readonly columns?: number | undefined;
  /** The title, one piece for each row. */
  readonly head: readonly string[];
  /** Quiet words behind the last row of it; whoever gives them has measured that they have room there. */
  readonly note?: Wording | undefined;
  /** No empty rows: in a window that needs them for the words. */
  readonly isTight?: boolean;
  /** Of the window; without it the terminal is asked. A low one has no empty row below the title. */
  readonly rows?: number | undefined;
  /** A frame where no surface can be drawn. */
  readonly hasFrame?: boolean;
  readonly children?: ReactNode;
}) {
  const { stdout } = useStdout();
  const { hasSurfaces } = rolesOf(theme);
  const rows = head.map((title, index) => (
    <RaisedRow
      key={index}
      theme={theme}
      columns={columns}
      title={title}
      asks={index === 0}
      isNoteBeside
      {...(index === head.length - 1 && note !== undefined ? { note } : {})}
    />
  ));
  const isInside = !hasSurfaces && hasFrame;
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Surface
        theme={theme}
        columns={columns}
        isTight={isTight}
        hasEdges={!isTight}
        hasGap={airOfQuestion(hasSurfaces, ofWindow ?? stdout?.rows) > 2}
        hasKeys={hasFrame}
        head={isInside || rows.length === 0 ? undefined : rows}
      >
        {isInside ? rows : null}
        {children}
      </Surface>
    </Box>
  );
}
