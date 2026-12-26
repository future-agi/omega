import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { PickList, searchRows, type PickListProps, type PickRow } from "./PickList.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ESC = "\u001b";
const FRUIT: readonly PickRow[] = ["Apple", "Banana", "Cherry"].map((words) => ({
  id: words.toLowerCase(),
  words,
}));

function list(props: Partial<PickListProps> = {}) {
  const onPick = vi.fn(() => "closed" as const);
  const onBack = vi.fn();
  const element = (more: Partial<PickListProps> = {}) => (
    <PickList
      theme={defaultTuiTheme}
      title="Which one?"
      rows={FRUIT}
      columns={80}
      terminalRows={30}
      onPick={onPick}
      onBack={onBack}
      {...props}
      {...more}
    />
  );
  const view = render(element());
  return {
    ...view,
    onPick,
    onBack,
    again: (more: Partial<PickListProps>) => view.rerender(element(more)),
    frame: () => view.lastFrame() ?? "",
  };
}
const marked = (frame: string): string =>
  frame
    .split("\n")
    .find((line) => line.includes("❯"))
    ?.replace("❯", "")
    .trim() ?? "";

describe("PickList", () => {
  it("has a title, its lines and one hint, without a frame", () => {
    const { frame } = list();
    expect(frame()).toContain("Which one?");
    expect(marked(frame())).toBe("Apple");
    expect(frame()).toContain("Enter chooses · Esc back");
    expect(frame()).not.toMatch(/[│╭╰]/u);
    expect(frame()).not.toMatch(/\b1\./u);
  });

  it("Up and Down move, from the first line to the last one and back, and Enter takes the marked line", async () => {
    const { stdin, frame, onPick } = list();
    stdin.write(UP);
    await vi.waitFor(() => expect(marked(frame())).toBe("Cherry"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toBe("Apple"));
    stdin.write(DOWN);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toBe("Cherry"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onPick).toHaveBeenCalledWith("cherry", ""));
  });

  it("typing leaves the lines that hold it; Esc takes the text away first and goes back second", async () => {
    const { stdin, frame, onBack, onPick } = list();
    stdin.write("an");
    await vi.waitFor(() => expect(frame()).toContain("Search: an"));
    expect(marked(frame())).toBe("Banana");
    expect(frame()).not.toContain("Cherry");
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain("Cherry"));
    expect(onBack).not.toHaveBeenCalled();
    stdin.write("cherry\r"); // typed ahead in one read: Enter takes what the text found
    await vi.waitFor(() => expect(onPick).toHaveBeenCalledWith("cherry", "cherry"));
  });

  it("Esc without typed text goes back", async () => {
    const { stdin, onBack } = list();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onBack).toHaveBeenCalledOnce());
  });

  it("digits are text: a name can begin with one, and no line is taken by a number nobody sees", async () => {
    const { stdin, frame, onPick } = list({ rows: [...FRUIT, { id: "4o", words: "gpt-4o" }] });
    stdin.write("4");
    await vi.waitFor(() => expect(marked(frame())).toBe("gpt-4o"));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("never shows a pasted key", async () => {
    const { stdin, frame } = list();
    stdin.write("\u001b[200~sk-ant-api03-FAKEfakeFAKEfakeFAKEfake\u001b[201~");
    await vi.waitFor(() => expect(frame()).toContain("looks like a key"));
    expect(frame()).not.toContain("FAKEfake");
    expect(frame()).toContain("Cherry");
  });

  it("shows nothing of a key that comes letter by letter, or in pieces", async () => {
    for (const pieces of [[..."sk-ant-api03-FAKEfake"], ["sk-ant-", "api03-FAKE", "fakeFAKE"]]) {
      const { stdin, frame, frames, unmount } = list();
      for (const piece of pieces) stdin.write(piece);
      await vi.waitFor(() => expect(frame()).toContain("looks like a key"));
      await new Promise((done) => setTimeout(done, 60));
      expect(frames.join("\n")).not.toMatch(/ant|api03|FAKE/u);
      unmount();
    }
  });

  it("keeps the mark on its line when another one comes above it", async () => {
    const { stdin, frame, again, onPick } = list();
    stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toBe("Banana"));
    again({ rows: [{ id: "new", words: "New one" }, ...FRUIT] });
    await vi.waitFor(() => expect(frame()).toContain("New one"));
    expect(marked(frame())).toBe("Banana");
    stdin.write("\r");
    await vi.waitFor(() => expect(onPick).toHaveBeenCalledWith("banana", ""));
  });

  it("shows as many lines as fit, with the mark always among them and the last lines below", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: `${i}`, words: `Line ${i}.` }));
    const { stdin, frame } = list({
      rows,
      terminalRows: 24,
      lastRows: [{ id: "more", words: "Something else" }],
    });
    expect(frame().split("\n").length).toBeLessThanOrEqual(18);
    expect(frame()).toContain("Something else");
    for (let i = 0; i < 30; i += 1) stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toBe("Line 30."));
    expect(frame().split("\n").length).toBeLessThanOrEqual(18);
  });

  it("says how many more it has and that typing finds one, wherever the mark stands, and not while something is typed", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: `${i}`, words: `Line ${i}.` }));
    const { stdin, frame } = list({ rows, terminalRows: 24 });
    const shown = frame().split("\n").filter((line) => /Line \d/u.test(line)).length;
    const more = `${60 - shown} more · type a name to find one`;
    expect(frame()).toContain(more);
    expect(frame()).not.toContain("Type to search");
    for (let i = 0; i < 59; i += 1) stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(frame())).toBe("Line 59."));
    expect(frame()).toContain(more);
    stdin.write("line 5");
    await vi.waitFor(() => expect(frame()).toContain("Search: line 5"));
    expect(frame()).not.toContain("type a name");
    expect(marked(frame())).toBe("Line 5.");
  });

  it("says that typing searches it when all of a long list is on the screen", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `${i}`, words: `Line ${i}.` }));
    const { frame } = list({ rows, terminalRows: 60 });
    expect(frame()).toContain("Type to search");
    expect(frame()).not.toContain("more");
  });

  it("a step back shows it as it was left: with the typed text", async () => {
    const onTyped = vi.fn();
    const { frame, stdin } = list({ typed: "ch", onTyped });
    expect(frame()).toContain("Search: ch");
    expect(marked(frame())).toBe("Cherry");
    stdin.write("e");
    await vi.waitFor(() => expect(onTyped).toHaveBeenLastCalledWith("che"));
  });

  it("a click takes no line, because where it falls is not known", async () => {
    const { stdin, onPick } = list();
    stdin.write("\u001b[<0;1;1M");
    await new Promise((done) => setTimeout(done, 60));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("starts at the line it is told to", () => {
    expect(marked(list({ startAt: "cherry" }).frame())).toBe("Cherry");
  });

  it("opened by itself, it takes no Enter that comes with other typing", async () => {
    const { stdin, frame, onPick } = list({ openedItself: true });
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).not.toContain("Enter chooses · Esc back"));
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("searchRows", () => {
  it("takes every word, in any order, those that begin with it first", () => {
    const rows = [
      { id: "1", words: "openai/gpt-6", more: "OpenRouter" },
      { id: "2", words: "gpt-6", more: "OpenAI" },
    ];
    expect(searchRows(rows, "gpt").map(({ id }) => id)).toEqual(["2", "1"]);
    expect(searchRows(rows, "router gpt").map(({ id }) => id)).toEqual(["1"]);
    expect(searchRows(rows, "  ")).toBe(rows);
  });
});
