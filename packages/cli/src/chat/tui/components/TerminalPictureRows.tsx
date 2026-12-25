import { Box, Text } from "ink";
import { terminalPictureRows, type TerminalPicture } from "../terminal-pictures.js";

export interface TerminalPictureRowsProps {
  readonly picture: TerminalPicture | undefined;
  /** Columns of the window, when they are known. */
  readonly columns: number | undefined;
  /** Columns of the window that the text around the picture takes. */
  readonly indent: number;
}

/**
 * A picture the terminal has, as rows of its own: one text row for each row of the picture. A window made narrower
 * than the picture since shows the text beside it alone.
 */
export function TerminalPictureRows({ picture, columns, indent }: TerminalPictureRowsProps) {
  if (picture === undefined || (columns !== undefined && picture.columns > columns - indent))
    return null;
  return (
    <Box flexDirection="column" flexShrink={0}>
      {terminalPictureRows(picture).map((row, y) => (
        <Text key={y} wrap="truncate-end">
          {row}
        </Text>
      ))}
    </Box>
  );
}
