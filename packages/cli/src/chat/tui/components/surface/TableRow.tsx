/**
 * A row of a table inside an answer, only as wide as the table. The head is told apart by its quiet words; no row has a fill and no line
 * stands below the head. Whoever lays the cells out alone (links and code inside a cell) takes {@link tableLook} for the same look.
 */
import { Box, Text } from "ink";
import type { WithTheme } from "../../types.js";
import { rolesOf } from "../../theme.js";
import { cellWidth } from "../../../cell-width.js";
import { fillOf, usePlace, type Fill } from "./place.js";
import { layRow, type Piece } from "./Row.js";
import { toneColour, type Tone } from "./Words.js";

export interface TableLook {
  readonly tone: Tone;
  readonly bold: boolean;
  readonly fill: Fill | undefined;
}
const HEAD: TableLook = { tone: "bright", bold: true, fill: undefined };
const BODY: TableLook = { tone: "text", bold: false, fill: undefined };
export const tableLook = (isHead: boolean): TableLook => (isHead ? HEAD : BODY);

export function TableRow({
  theme,
  columns,
  cells,
  pieces,
  isHead = false,
}: WithTheme & {
  readonly columns?: number | undefined;
  /** Of the whole table, the same for all its rows. */
  readonly cells: number;
  readonly pieces: readonly Piece[];
  readonly isHead?: boolean;
}) {
  const place = usePlace(columns);
  const look = tableLook(isHead);
  const room = Math.min(cells, place.room);
  const colour = fillOf(rolesOf(theme), look.fill);
  const on = look.fill ?? place.on;
  const fillProps = colour === undefined ? {} : { backgroundColor: colour };
  const words = layRow(pieces, room);
  const used = words.reduce((sum, { text }) => sum + cellWidth(text), 0);
  return (
    <Box marginLeft={place.left + place.pad} width={room}>
      <Text wrap="truncate-end" {...fillProps}>
        {words.length === 0 ? " " : null}
        {words.map((word, index) => (
          <Text
            key={index}
            color={toneColour(theme, word.tone ?? look.tone, on)}
            bold={word.bold ?? look.bold}
            {...fillProps}
          >
            {word.text}
          </Text>
        ))}
        {colour === undefined ? "" : " ".repeat(Math.max(0, room - used))}
      </Text>
    </Box>
  );
}
