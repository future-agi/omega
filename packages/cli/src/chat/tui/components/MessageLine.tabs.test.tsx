import { describe, expect, it } from "vitest";
import { renderToString } from "ink";
import { MessageLine } from "./MessageLine.js";
import { plainTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";

function cardRows(message: TuiMessage, columns: number): string[] {
  const frame = renderToString(
    <MessageLine theme={plainTuiTheme} message={message} columns={columns} />,
    { columns },
  );
  expect(frame).not.toContain("\t");
  return frame.split("\n").filter((line) => line.trim() !== "");
}

/** Ink counts a tab as no cell and the terminal draws up to 8: a row with one would run past the card's width. */
function expectWithin(rows: readonly string[], columns: number): void {
  expect(rows.length).toBeGreaterThan(2);
  for (const row of rows) expect(row.trimEnd().length, row).toBeLessThanOrEqual(columns);
}

describe("tool cards expand tabs so every row keeps to the card's width", () => {
  it("tab-indented command output", () => {
    const message: TuiMessage = {
      id: "make",
      role: "tool",
      text: "",
      tool: {
        name: "shell",
        state: "ok",
        detail: "cat\tMakefile",
        output: "build:\n\tgo build ./...\n\t\tgo vet\nPID\tCMD\n1\tinit",
        elapsedMs: 10,
      },
    };
    const rows = cardRows(message, 60);
    expectWithin(rows, 60);
    expect(rows.join("\n")).toContain("    go build ./...");
    expect(rows.join("\n")).toContain("PID CMD");
  });

  it("tab-indented diff rows on an edit card", () => {
    const diff = [
      "--- a/main.go",
      "+++ b/main.go",
      "@@ -1,2 +1,2 @@",
      " func main() {",
      "-\treturn",
      "+\t\treturn nil",
      " }",
    ].join("\n");
    const message: TuiMessage = {
      id: "edit",
      role: "tool",
      text: "",
      tool: { name: "file_edit", state: "ok", detail: "main.go", output: diff, elapsedMs: 10 },
    };
    const rows = cardRows(message, 70);
    expectWithin(rows, 70);
    expect(rows.join("\n")).toContain("return nil");
  });
});
