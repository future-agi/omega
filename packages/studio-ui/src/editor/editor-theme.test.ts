import { describe, expect, it } from "vitest";
import { editorThemeSpec } from "./editor-theme.js";

describe("editorThemeSpec", () => {
  it("styles both editors the same except for the scroller height", () => {
    const tall = editorThemeSpec("60vh");
    const short = editorThemeSpec("min(320px, 45vh)");
    expect(tall[".cm-scroller"]).toEqual({ maxHeight: "60vh", overflow: "auto" });
    expect(short[".cm-scroller"]).toEqual({ maxHeight: "min(320px, 45vh)", overflow: "auto" });
    expect(tall["&"]).toEqual({ fontSize: "13px", border: "1px solid var(--border)", borderRadius: "6px", background: "var(--surface)", color: "var(--text)" });
    expect(tall["&.cm-focused"]).toEqual({ outline: "2px solid var(--focus)", outlineOffset: "1px" });
    expect(tall[".cm-content"]).toEqual({ fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", caretColor: "var(--text)" });
    expect(tall[".cm-gutters"]).toEqual({ background: "transparent", border: "none", color: "var(--muted)" });
    expect({ ...tall, ".cm-scroller": short[".cm-scroller"] }).toEqual(short);
  });
});
