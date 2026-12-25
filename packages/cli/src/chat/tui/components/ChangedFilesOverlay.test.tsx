import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangedFile, ChangedFiles } from "../changed-files.js";
import { defaultTuiTheme } from "../theme.js";
import { ChangedFilesOverlay } from "./ChangedFilesOverlay.js";

const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const PAGE_DOWN = "\u001b[6~";

function file(path: string, more: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    additions: 1,
    deletions: 0,
    isNew: false,
    isBinary: false,
    diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+text of ${path}`,
    ...more,
  };
}

const views: { unmount(): void }[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.unmount();
});

function open(
  changed: Partial<ChangedFiles> & Pick<ChangedFiles, "files">,
  size: { readonly columns?: number; readonly rows?: number } = {},
) {
  const onClose = vi.fn();
  const view = render(
    <ChangedFilesOverlay
      theme={defaultTuiTheme}
      changed={{ open: () => Promise.reject(new Error("not expected")), ...changed }}
      columns={size.columns ?? 80}
      rows={size.rows ?? 24}
      onClose={onClose}
    />,
  );
  views.push(view);
  const frame = (): string => view.lastFrame() ?? "";
  const press = async (key: string, seen: string): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
    view.stdin.write(key);
    await vi.waitFor(() => expect(frame()).toContain(seen));
  };
  return { ...view, frame, press, onClose };
}

describe("the list of changed files", () => {
  it("opens the chosen file, goes back to the list and closes", async () => {
    const { frame, press, stdin, onClose } = open({
      files: [
        file("tracked.txt", { additions: 12, deletions: 3 }),
        file("created.txt", { isNew: true }),
        file("logo.png", { isBinary: true }),
      ],
    });
    expect(frame()).toContain("changed files · 3");
    expect(frame()).toContain("▸ +12 -3  tracked.txt ");
    expect(frame()).toContain("  +1 -0   created.txt (new)");
    expect(frame()).toContain("  binary  logo.png");
    await press("2", "▸ +12 -3  tracked.txt");
    await press(DOWN, "▸ +1 -0   created.txt (new)");
    await press("\r", "+text of created.txt");
    expect(frame()).toContain("+1 -0 · new file");
    expect(frame()).not.toContain("tracked.txt");
    await press("\u001b", "changed files · 3");
    expect(onClose).not.toHaveBeenCalled();
    stdin.write("\u001b");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("scrolls a long list and a long diff inside the window", async () => {
    const long = Array.from({ length: 200 }, (_, index) => `+line ${index + 1}.`).join("\n");
    const files = Array.from({ length: 300 }, (_, index) =>
      file(`f${index + 1}.ts`, { diff: `diff --git a/x b/x\n@@ -0,0 +1,200 @@\n${long}` }),
    );
    const { frame, press } = open({ files });
    expect(frame().split("\n").length).toBeLessThanOrEqual(22);
    expect(frame()).toContain("1–15 of 300");
    await press("G", "▸ +1 -0  f300.ts");
    expect(frame()).toContain("286–300 of 300");
    await press("g", "▸ +1 -0  f1.ts");
    await press("\u001b[<65;5;5M", "▸ +1 -0  f4.ts");
    await press("\r", "lines 2–16 of 202");
    expect(frame()).toContain("│ @@ -0,0 +1,200 @@");
    await press("k", "lines 1–15 of 202");
    expect(frame()).toContain("│ diff --git a/x b/x");
    await press(DOWN, "lines 2–16 of 202");
    expect(frame()).toContain("+line 14.");
    await press(PAGE_DOWN, "lines 16–30 of 202");
    await press("G", "+line 200.");
    expect(frame()).toContain("lines 188–202 of 202");
    expect(frame().split("\n").length).toBeLessThanOrEqual(22);
  });

  it("draws a tab as spaces and a hidden character as its code, each line on one row", async () => {
    const wide = `${"x".repeat(100)}END`;
    const { frame, press } = open({
      files: [
        file("a\u202eb\nc.go", {
          diff: `diff --git a/a b/a\n@@ -0,0 +1,4 @@\n+\tif ok {\r\n+\t\treturn\n+a\u202eb\u001b[2Jc\n+${wide}\n+end`,
        }),
      ],
    });
    expect(frame()).toContain("a\\u202eb\\u000ac.go");
    await press("\r", "+    if ok {");
    expect(frame()).toContain("+        return ");
    expect(frame()).toContain("+a\\u202eb\\u001b[2Jc");
    expect(frame()).not.toContain("\t");
    expect(frame()).not.toContain("\\u000d");
    const width = frame().split("\n")[0]!.length;
    expect(
      frame()
        .split("\n")
        .every((row) => row.length === width),
    ).toBe(true);
    expect(frame()).not.toContain("END");
    await press(RIGHT, "END");
    await press(LEFT, "+    if ok {");
  });

  it("keeps the frame whole in a small window", () => {
    const { frame } = open(
      {
        files: [
          file(`${"very/deep/".repeat(12)}name.ts`, { isNew: true }),
          file("漢字".repeat(40)),
        ],
      },
      { columns: 40, rows: 14 },
    );
    expect(frame()).toContain("name.ts (new)");
    expect(frame().split("\n")).toHaveLength(7);
  });

  it("opens the file of /diff <path>, and says when none has that name", async () => {
    const files = [file("src/one.ts"), file("src/two.ts")];
    const asked = open({ files, path: "two.ts" });
    await vi.waitFor(() => expect(asked.frame()).toContain("+text of src/two.ts"));
    await asked.press("\u001b", "▸ +1 -0  src/two.ts");
    const missing = open({ files, path: "three.ts" });
    expect(missing.frame()).toContain("none of them is three.ts, so here is the whole list");
  });

  it("does not make a string for each line of an opened file", async () => {
    const { press } = open({ files: [file("a.ts")] });
    const diff = file("a.ts").diff;
    const split = vi.spyOn(String.prototype, "split");
    await press("\r", "+text of a.ts");
    const texts = split.mock.contexts.map(String);
    split.mockRestore();
    expect(texts).not.toContain(diff);
  });
});

describe("a new file that was too large to read for the list", () => {
  const large = file("data.csv", { isNew: true, additions: 0, diff: "", unreadBytes: 60 << 20 });

  it("shows its size, and reads it when it is opened", async () => {
    let answer: (file: ChangedFile) => void = () => {};
    const reads: string[] = [];
    const { frame, press } = open({
      files: [large, file("b.ts")],
      open: (asked) => {
        reads.push(asked.path);
        return new Promise((resolve) => (answer = resolve));
      },
    });
    expect(frame()).toContain("▸ 60 MB  data.csv (new)");
    expect(reads).toEqual([]);
    await press("\r", "reading the file…");
    expect(reads).toEqual(["data.csv"]);
    answer(file("data.csv", { isNew: true, cutFromBytes: 100 << 20 }));
    await vi.waitFor(() => expect(frame()).toContain("+text of data.csv"));
    expect(frame()).toContain("the first 64 MB of 100 MB");
  });

  it("says why it cannot be read", async () => {
    const { press } = open({
      files: [large],
      open: () => Promise.reject(new Error("EACCES: permission denied")),
    });
    await press("\r", "could not read this file: EACCES: permission denied");
  });

  it("drops an answer that comes after the person went back", async () => {
    let answer: (file: ChangedFile) => void = () => {};
    const { frame, press } = open({
      files: [large, file("b.ts")],
      open: () => new Promise((resolve) => (answer = resolve)),
    });
    await press("\r", "reading the file…");
    await press("\u001b", "changed files · 2");
    answer(file("data.csv"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(frame()).toContain("changed files · 2");
  });
});
