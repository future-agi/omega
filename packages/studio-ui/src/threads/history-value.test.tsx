// A checkpoint's state values in Details read as labelled values, not JSON; long text is clamped until asked for.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { HistoryValue } from "./HistoryValue.js";
import { CLAMP_CHARACTERS, CLAMP_LINES, MAX_DEPTH, clampLines, clampText, readableValue } from "./history-value.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const words = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

describe("readableValue", () => {
  it("says plain values in words", () => {
    expect(readableValue("Hello")).toEqual({ kind: "text", text: "Hello", quiet: false });
    expect(readableValue("")).toEqual({ kind: "text", text: "Empty text", quiet: true });
    expect(readableValue(null)).toEqual({ kind: "text", text: "None", quiet: true });
    expect(readableValue(3)).toEqual({ kind: "text", text: "3", quiet: false });
    expect(readableValue(false)).toEqual({ kind: "text", text: "false", quiet: false });
    expect(readableValue([])).toEqual({ kind: "text", text: "Empty list", quiet: true });
    expect(readableValue({})).toEqual({ kind: "text", text: "Nothing", quiet: true });
  });

  it("puts a short list of plain values on one line and lays out anything else as labelled fields", () => {
    expect(readableValue(["a", 2, true])).toEqual({ kind: "text", text: "a, 2, true", quiet: false });
    expect(readableValue({ route: { next: "fast" } })).toEqual({ kind: "fields", fields: [{ label: "route", value: { next: "fast" } }] });
    expect(readableValue([{ role: "user" }, "x"])).toEqual({ kind: "fields", fields: [{ label: "Item 1", value: { role: "user" } }, { label: "Item 2", value: "x" }] });
    expect(readableValue(["x".repeat(50), "y".repeat(50)]).kind).toBe("fields");
  });

  it("reads a value nested too deep as indented JSON, clamped by lines", () => {
    expect(readableValue({ a: { b: 1 } }, MAX_DEPTH)).toEqual({ kind: "json", text: '{\n  "a": {\n    "b": 1\n  }\n}' });
    const lines = Array.from({ length: CLAMP_LINES + 3 }, (_, index) => `line ${index}`).join("\n");
    expect(clampLines(lines)).toEqual({ head: `${lines.split("\n").slice(0, CLAMP_LINES).join("\n")}\n…`, clamped: true });
    expect(clampLines("a\nb")).toEqual({ head: "a\nb", clamped: false });
  });

  it("keeps a key named like a prototype member as an ordinary field", () => {
    const value = JSON.parse('{"__proto__": "kept", "constructor": 1}') as unknown;
    expect(readableValue(value)).toEqual({ kind: "fields", fields: [{ label: "__proto__", value: "kept" }, { label: "constructor", value: 1 }] });
  });
});

describe("clampText", () => {
  it("leaves short text whole and cuts long text near a word boundary", () => {
    expect(clampText("short")).toEqual({ head: "short", clamped: false });
    const long = "word ".repeat(80);
    const { head, clamped } = clampText(long);
    expect(clamped).toBe(true);
    expect(head.endsWith("word…")).toBe(true);
    expect(head.length).toBeLessThanOrEqual(CLAMP_CHARACTERS + 1);
  });
});

describe("HistoryValue", () => {
  it("renders an object as nested labelled lines, with no JSON punctuation", () => {
    const markup = renderToStaticMarkup(<HistoryValue label="nodes" value={{ route: { next: "fast" }, notes: ["a", "b"], title: null }} />);
    expect(markup).toContain("<dl");
    expect(markup).toContain("<dt>route</dt>");
    expect(markup).toContain("<dt>next</dt>");
    expect(words(markup)).toContain("next fast");
    expect(words(markup)).toContain("notes a, b");
    expect(words(markup)).toContain("title None");
    expect(markup).not.toContain("&quot;");
    expect(markup).not.toContain("{");
  });

  it("escapes keys and values", () => {
    const markup = renderToStaticMarkup(<HistoryValue label="x" value={{ "<script>": "<img src=x>" }} />);
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).toContain("&lt;img src=x&gt;");
    expect(markup).not.toContain("<img");
  });

  it("clamps long text with Show all, and Show less folds it again", () => {
    const long = `${"a".repeat(CLAMP_CHARACTERS)} tail-end`;
    host = new ActionHost(() => <HistoryValue label="answer" value={long} />);
    const shown = () => renderToStaticMarkup(<>{host!.tree}</>);
    expect(shown()).not.toContain("tail-end");
    const more = () => controls(host!.tree, "history-value-more")[0]!;
    const props = () => more().props as Record<string, unknown>;
    expect(props()["aria-expanded"]).toBe(false);
    expect(props()["aria-label"]).toBe("Show all of the answer");
    click(host, "history-value-more");
    expect(shown()).toContain("tail-end");
    expect(more().props.children).toBe("Show less");
    click(host, "history-value-more");
    expect(shown()).not.toContain("tail-end");
  });

  it("names a long value in plain words by where it sits, not as a run of keys", () => {
    const long = `${"a".repeat(CLAMP_CHARACTERS)} tail-end`;
    const markup = renderToStaticMarkup(<HistoryValue label="steps" value={[{ output: long }, { output: long }]} />);
    expect(markup).toContain('aria-label="Show all of the output of item 2 in steps"');
    expect(markup).not.toContain("output of item 2 of steps");
    expect(markup).not.toMatch(/Show all of steps Item/);
  });

  it("keeps long JSON in a named box that wraps in place, open or folded, with no scroll stop of its own", () => {
    const deep = { a: { b: { c: { d: Array.from({ length: CLAMP_LINES + 4 }, (_, index) => ({ index })) } } } };
    host = new ActionHost(() => <HistoryValue label="checkpoints" value={deep} />);
    const box = () => controls(host!.tree, "history-value")[0]!.props as Record<string, unknown>;
    for (const step of ["folded", "open"]) {
      expect(box()["tabIndex"], step).toBeUndefined();
      expect(box()["role"], step).toBe("group");
      expect(String(box()["aria-label"]), step).toMatch(/^The .*checkpoints as JSON$/);
      if (step === "folded") click(host, "history-value-more");
    }
    expect(controls(host.tree, "history-value-more")[0]!.props.children).toBe("Show less");
  });

  it("offers no Show all for short text", () => {
    host = new ActionHost(() => <HistoryValue label="answer" value="Hello" />);
    expect(controls(host.tree, "history-value-more")).toHaveLength(0);
  });
});
