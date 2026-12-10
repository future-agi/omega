import { EditorView } from "@codemirror/view";

/** The theme both code editors share (the Studio editor and the fork form's); only the scroller's height differs. */
export const editorThemeSpec = (maxHeight: string) => ({
  "&": { fontSize: "13px", border: "1px solid var(--border)", borderRadius: "6px", background: "var(--surface)", color: "var(--text)" },
  "&.cm-focused": { outline: "2px solid var(--focus)", outlineOffset: "1px" },
  ".cm-content": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", caretColor: "var(--text)" },
  ".cm-gutters": { background: "transparent", border: "none", color: "var(--muted)" },
  ".cm-scroller": { maxHeight, overflow: "auto" }
});

export const editorTheme = (maxHeight: string) => EditorView.theme(editorThemeSpec(maxHeight));
