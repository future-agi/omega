import stringWidth from "string-width";

/** Cells per tab stop. The TUI never hands Ink a raw tab: Ink measures it as 0 cells, the terminal draws up to 8. */
export const TAB_WIDTH = 4;

/** Replace every tab with spaces up to the next tab stop, counting display cells from each line start. */
export function expandTabs(text: string, tabWidth: number = TAB_WIDTH): string {
  if (!text.includes("\t")) return text;
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      let col = 0;
      const pieces = line.split("\t");
      pieces.forEach((piece, i) => {
        out += piece;
        col += stringWidth(piece);
        if (i < pieces.length - 1) {
          const pad = tabWidth - (col % tabWidth);
          out += " ".repeat(pad);
          col += pad;
        }
      });
      return out;
    })
    .join("\n");
}
