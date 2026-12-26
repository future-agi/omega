import { afterEach, describe, expect, it, vi } from "vitest";
import { cellWidth } from "../../cell-width.js";
import { changedFiles, changesInWords, diffRows, fitsWindow } from "../diff-rows.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { DiffView } from "./DiffView.js";
import { MessageLine } from "./MessageLine.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const DOWN = "\u001b[B";
const ENTER = "\r";
const ESC = "\u001b";

/** A diff of new files, each with so many lines. */
function added(files: Readonly<Record<string, number>>): string {
  return Object.entries(files)
    .map(([name, lines]) =>
      [
        `diff --git a/${name} b/${name}`,
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        `+++ b/${name}`,
        `@@ -0,0 +1,${lines} @@`,
        ...Array.from({ length: lines }, (_, line) => `+${name} line ${line + 1}`),
        "",
      ].join("\n"),
    )
    .join("");
}

function open(diff: string, columns = 80, rows = 16) {
  const onClose = vi.fn();
  const onCopy = vi.fn((_text: string) => "Copied.");
  const { stdin, lastFrame } = render(
    <DiffView
      theme={defaultTuiTheme}
      diff={diff}
      label="working tree"
      columns={columns}
      rows={rows}
      onClose={onClose}
      onCopy={onCopy}
    />,
  );
  const frame = (): string => lastFrame() ?? "";
  const press = async (key: string, seen: string): Promise<void> => {
    stdin.write(key);
    await vi.waitFor(() => expect(frame()).toContain(seen));
  };
  return { stdin, frame, press, onClose, onCopy };
}

describe("a diff that is larger than the window", () => {
  const files = { "src/cart.js": 40, "src/prices.js": 3, "test/cart.test.js": 90 };

  it("lists the files, shows the first lines of the chosen one and opens it whole", async () => {
    const { frame, press, onClose, stdin } = open(added(files));
    expect(frame()).toContain("Changes · 1 of 3 files · +133 −0\n");
    expect(frame()).toContain("src/cart.js line 1");
    expect(frame()).toContain("Enter opens · Esc back");
    // A file whose lines are all there needs no key to see the rest.
    await press(DOWN, "src/prices.js line 3");
    expect(frame()).not.toContain("Enter opens");
    await press(DOWN, "test/cart.test.js line 1");
    await press(ENTER, "1 to 11 of 91");
    await press("G", "test/cart.test.js line 90");
    expect(frame()).toContain("81 to 91 of 91");
    await press(ESC, "Changes · 3 of 3 files");
    expect(onClose).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("is never higher than its rows, in a small window and with many files too", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, n) => [`src/deep/f${n}.ts`, 30]),
    );
    for (const [columns, rows] of [
      [80, 16],
      [40, 10],
      [150, 37],
    ] as const) {
      const { frame, press } = open(added(many), columns, rows);
      const height = frame().split("\n").length;
      expect(height).toBeLessThanOrEqual(rows);
      await press("G", "src/deep/f199.ts");
      expect(frame().split("\n")).toHaveLength(height);
      await press(ENTER, "f199.ts line 1");
      expect(frame().split("\n")).toHaveLength(height);
      for (const line of frame().split("\n")) expect(cellWidth(line)).toBeLessThanOrEqual(columns);
    }
  });

  it("opens a single file at once, and Enter closes it", async () => {
    const { frame, stdin, onClose, onCopy, press } = open(added({ "a.txt": 30 }));
    expect(frame()).toContain("1 to 11 of 31");
    await press("c", "Copied.");
    expect(onCopy.mock.calls[0]![0]).toContain("+a.txt line 30");
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});

describe("the rows of a diff", () => {
  it("a long line goes on in the next row, and nothing of it is lost", () => {
    const long = "x".repeat(100);
    const diff = `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-short\n+${long}\n`;
    const rows = diffRows(changedFiles(diff), 48);
    expect(rows.map((row) => row.numbers)).toEqual(["     ", " 1   ", "    1", "     ", "     "]);
    expect(
      rows
        .filter((row) => row.kind === "add")
        .map((row) => row.text)
        .join(""),
    ).toBe(`+${long}`);
  });

  it("says why a file has no lines", () => {
    const head = "diff --git a/a b/b\n";
    const said = (rest: string) => diffRows(changedFiles(head + rest), 80).map((row) => row.text);
    expect(said("Binary files a/a and b/b differ\n")[0]).toContain("not a text file");
    expect(said("similarity index 100%\nrename from a\nrename to b\n")).toEqual([
      "Only the name is new.",
    ]);
    expect(said("old mode 100644\nnew mode 100755\n")).toEqual(["Now it can be run as a program."]);
    expect(said("old mode 100755\nnew mode 100644\n")).toEqual([
      "It can no longer be run as a program.",
    ]);
    expect(said("old mode 100644\nnew mode 100664\n")).toEqual(["Nothing in the text changed."]);
    expect(said("new file mode 100644\nindex 0000000..e69de29\n")).toEqual(["The file is empty."]);
  });

  it("names stand in their own script, also those of files without lines", () => {
    const quoted =
      '"a/\\340\\244\\256\\340\\245\\202 1.bin" "b/\\340\\244\\256\\340\\245\\202 1.bin"';
    const files = changedFiles(
      `diff --git ${quoted}\nindex 1..2 100644\nBinary files differ\ndiff --git a/b.js b/b.js\nold mode 100644\nnew mode 100755\n`,
    );
    expect(files.map((file) => file.path)).toEqual(["मू 1.bin", "b.js"]);
  });

  it("a removed line that looks like a file header is a line", () => {
    const diff =
      "diff --git a/a.sql b/a.sql\n--- a/a.sql\n+++ b/a.sql\n@@ -1,2 +1 @@\n--- comment\n select 1\n";
    expect(diffRows(changedFiles(diff), 80).map((row) => row.kind)).toEqual([
      "hunk",
      "del",
      "context",
    ]);
  });
});

describe("a diff that fits the window", () => {
  it("stands in the chat with every line", () => {
    const diff = added({ "src/cart.js": 12, "src/coupons.js": 5 });
    expect(fitsWindow(diff, 80, 45)).toBe(true);
    expect(fitsWindow(diff, 80, 24)).toBe(false);
    expect(changesInWords(diff, "staged")).toBe("2 files changed, +17 −0 · staged");
    const card = (shownWhole?: true): string =>
      render(
        <MessageLine
          theme={defaultTuiTheme}
          columns={80}
          message={{
            id: "1",
            role: "tool",
            text: "",
            tool: {
              name: "diff",
              state: "ok",
              detail: "working tree",
              output: diff,
              ...(shownWhole !== undefined ? { shownWhole } : {}),
            },
          }}
        />,
      ).lastFrame() ?? "";
    expect(card(true)).toContain("src/cart.js line 12");
    expect(card(true)).toContain("src/coupons.js line 5");
    expect(card(true)).not.toContain("more line");
    expect(card()).toContain("more line");
  });
});
