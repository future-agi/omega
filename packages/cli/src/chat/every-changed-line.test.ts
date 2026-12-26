/** A change is allowed by what stands on the card, so every line of it has to stand there, whatever it begins with. */
import { unifiedDiff } from "@omega/core";
import { expect, it } from "vitest";
import { editApprovalPreview, writeApprovalPreview } from "./approval-edit-preview.js";
import { partsOfDiff } from "./diff-lines.js";
import { colorizeUnifiedDiff, computeStat } from "./git-diff.js";
import { annotateDiffLines, prepareToolDiff, summarizeDiff } from "./tui/markdown-format.js";
import { highlightLines } from "./tui/syntax-highlight.js";
import { filesTouchedInDiffs } from "./tui/turn-summary.js";

const HEADERS = [
  "-- old",
  "++ i;",
  "-- a/x",
  "++ b/x",
  "diff --git a b",
  "index 1..2",
  "new file mode 100644",
  "deleted file mode 100644",
  "@@ -1 +1 @@",
];

it.each(HEADERS)("shows a line %j that goes and one that comes", (line) => {
  const [before, after] = ["first\nlast\n", `first\n${line}\nlast\n`];
  const goes = [
    writeApprovalPreview("a.sql", after, before),
    editApprovalPreview("a.sql", after, { path: "a.sql", oldString: `${line}\n`, newString: "" }),
  ];
  for (const text of goes) expect(text.split("\n")).toContain(`-${line}`);
  const comes = [
    writeApprovalPreview("a.sql", before, after),
    editApprovalPreview("a.sql", before, {
      path: "a.sql",
      oldString: "first\n",
      newString: `first\n${line}\n`,
    }),
  ];
  for (const text of comes) expect(text.split("\n")).toContain(`+${line}`);
});

it("shows as many changed lines as the change has", () => {
  const before = `${HEADERS.map((line, at) => `${line}\nkeep ${at}`).join("\n")}\n`;
  const after = `${HEADERS.map((_, at) => `keep ${at}`).join("\n")}\n`;
  const lines = writeApprovalPreview("a.sql", before, after).split("\n");
  expect(lines.filter((line) => line.startsWith("-"))).toEqual(HEADERS.map((line) => `-${line}`));
  expect(lines.filter((line) => line.startsWith("+"))).toEqual([]);
});

const GONE = `${HEADERS.map((line, at) => `${line}\nkeep ${at}`).join("\n")}\nend\n`;
const LEFT = `${HEADERS.map((_, at) => `keep ${at}`).join("\n")}\nend\n`;
/** As git writes it: with its own headers, two files in one text. */
const withGit = (path: string, before: string, after: string): string =>
  `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n${unifiedDiff(path, before, after)
    .split("\n")
    .filter((line) => !line.startsWith("diff --git "))
    .join("\n")}`;

it.each([
  ["that go", GONE, LEFT, 0, HEADERS.length],
  ["that come", LEFT, GONE, HEADERS.length, 0],
  // Beside each other in one place, as `--- a` right above `+++ b`, they look just like the headers of a file.
  ["that take each other's place", "x\n-- a/old.ts\ny\n", "x\n++ b/new.ts\ny\n", 1, 1],
] as const)(
  "counts and draws lines %s wherever a change is shown",
  (_what, before, after, added, removed) => {
    const one = unifiedDiff("a.sql", before, after);
    const two = `${withGit("a.sql", before, after)}\n${withGit("b.sql", before, after)}`;
    expect(computeStat(two)).toEqual({ files: 2, insertions: 2 * added, deletions: 2 * removed });
    expect(summarizeDiff(one)).toMatchObject({
      totalAdded: added,
      totalRemoved: removed,
      files: [{ path: "a.sql" }],
    });
    expect(
      summarizeDiff(two).files.map(({ path, added: come, removed: go }) => [path, come, go]),
    ).toEqual([
      ["a.sql", added, removed],
      ["b.sql", added, removed],
    ]);
    expect(filesTouchedInDiffs([one])).toEqual(["a.sql"]);
    expect(filesTouchedInDiffs([two])).toEqual(["a.sql", "b.sql"]);
    const kinds = (rows: readonly { readonly kind: string }[], kind: string): number =>
      rows.filter((row) => row.kind === kind).length;
    const { rows } = prepareToolDiff(one, 0);
    expect([kinds(rows, "add"), kinds(rows, "del"), kinds(rows, "header")]).toEqual([
      added,
      removed,
      0,
    ]);
    const numbered = annotateDiffLines(one.split("\n")).filter(
      ({ kind }) => kind === "add" || kind === "del",
    );
    for (const { text, kind, newNo, oldNo } of numbered)
      expect(
        (kind === "add" ? after : before).split("\n")[(kind === "add" ? newNo : oldNo)! - 1],
      ).toBe(text.slice(1));
    const colours = highlightLines(one.split("\n"), "diff").flat();
    expect([kinds(colours, "diffAdd"), kinds(colours, "diffDel")]).toEqual([added, removed]);
    const coloured = colorizeUnifiedDiff(one, true).split("\n");
    const shades = new Set(
      one
        .split("\n")
        .flatMap((line, at) =>
          partsOfDiff(one.split("\n"))[at] === "del"
            ? [coloured[at]!.slice(0, coloured[at]!.indexOf(line))]
            : [],
        ),
    );
    expect(shades.size).toBe(removed === 0 ? 0 : 1);
  },
);

it("takes a line behind the last hunk, or in a change that was cut off, by its beginning", () => {
  expect(
    partsOfDiff([
      "--- a/x",
      "+++ b/x",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "\\ No newline at end of file",
      "diff --git a/y b/y",
      "--- a/y",
    ]),
  ).toEqual(["outside", "outside", "hunk", "del", "add", "end", "outside", "outside"]);
  expect(partsOfDiff(["@@ -1,9 +1,9 @@", " a", "… 12 more lines", "--- a/y", "+++ b/y"])).toEqual([
    "hunk",
    "context",
    "outside",
    "outside",
    "outside",
  ]);
});

it("has no file headers", () => {
  const text = writeApprovalPreview("a.ts", "one\n", "two\n");
  expect(text.split("\n")).toEqual(["@@ -1,1 +1,1 @@", "-one", "+two"]);
});
