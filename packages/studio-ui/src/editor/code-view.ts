// The code editor's CodeMirror 6 view: one concern, loaded only by `import()` (CodeEditor.tsx), so it and CodeMirror sit
// in their own chunk. JavaScript and TypeScript are coloured by a small stream tokenizer (keywords, strings, template
// literals, comments, numbers), enough to read a node's code; the page adds no language package. Line numbers start at
// the file's line the node's code starts on, so they match your editor. Its style gets the page's CSP nonce.

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, defaultHighlightStyle, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting, type StringStream } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { editorTheme } from "./editor-theme.js";

// Reuse CodeMirror's tag groups without adding a tag-library dependency. These keys identify its built-in inks;
// only Studio tokens are rendered, so both the system theme and a theme change work without remounting the view.
const STUDIO_SYNTAX_INKS: Readonly<Record<string, string>> = {
  "#708": "var(--primary-ink)", // keywords
  "#219": "var(--info)", // atoms
  "#164": "var(--success)", // numbers / literals
  "#a11": "var(--error)", // strings
  "#085": "var(--success)", // type names
  "#940": "var(--muted)" // comments
};
const studioHighlightStyle = HighlightStyle.define(defaultHighlightStyle.specs.map((spec) => (
  typeof spec.color === "string"
    ? { ...spec, color: STUDIO_SYNTAX_INKS[spec.color] ?? "var(--text)" }
    : spec
)));

const KEYWORDS = new Set(("async await break case catch class const continue default delete do else export extends finally for from function " +
  "if import in instanceof interface let new of return static super switch throw try type typeof var void while yield as satisfies enum " +
  "implements readonly declare abstract private protected public keyof").split(" "));
const ATOMS = new Set(["true", "false", "null", "undefined", "this", "NaN", "Infinity"]);

interface ScriptState {
  /** Inside a block comment or a template literal that spans lines. */
  inside: "comment" | "template" | null;
}

function token(stream: StringStream, state: ScriptState): string | null {
  if (state.inside === "comment") {
    if (stream.skipTo("*/")) { stream.match("*/"); state.inside = null; } else stream.skipToEnd();
    return "comment";
  }
  if (state.inside === "template") return templateRest(stream, state);
  if (stream.eatSpace()) return null;
  if (stream.match("//")) { stream.skipToEnd(); return "comment"; }
  if (stream.match("/*")) { state.inside = "comment"; return token(stream, state) ?? "comment"; }
  const next = stream.peek();
  if (next === '"' || next === "'") {
    stream.next();
    let escaped = false;
    for (let char = stream.next(); char !== undefined; char = stream.next()) {
      if (char === next && !escaped) break;
      escaped = !escaped && char === "\\";
    }
    return "string";
  }
  if (next === "`") { stream.next(); state.inside = "template"; return templateRest(stream, state); }
  if (stream.match(/^(?:0x[0-9a-f_]+|\d[\d_]*(?:\.\d*)?(?:e[+-]?\d+)?n?)/i)) return "number";
  if (stream.match(/^[A-Za-z_$][\w$]*/)) {
    const word = stream.current();
    return KEYWORDS.has(word) ? "keyword" : ATOMS.has(word) ? "atom" : /^[A-Z]/.test(word) ? "typeName" : "variableName";
  }
  stream.next();
  return null;
}

function templateRest(stream: StringStream, state: ScriptState): string {
  let escaped = false;
  for (let char = stream.next(); char !== undefined; char = stream.next()) {
    if (char === "`" && !escaped) { state.inside = null; return "string"; }
    escaped = !escaped && char === "\\";
  }
  return "string";
}

const script = StreamLanguage.define<ScriptState>({
  name: "script",
  startState: () => ({ inside: null }),
  copyState: (state) => ({ ...state }),
  token,
  languageData: { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } }
});

export interface MountedCodeEditor {
  readonly text: () => string;
  readonly focus: () => void;
  readonly destroy: () => void;
}

export function mountCodeEditor(parent: HTMLElement, doc: string, options: {
  readonly nonce: string; readonly label: string; readonly firstLine: number; readonly onChange: (text: string) => void;
  /** ⌘↵ / Ctrl+Enter: the editor's primary action. */
  readonly onSubmit?: () => void;
}): MountedCodeEditor {
  const offset = options.firstLine - 1;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        EditorView.cspNonce.of(options.nonce),
        lineNumbers({ formatNumber: (line) => String(line + offset) }),
        history(),
        indentOnInput(),
        bracketMatching(),
        script,
        syntaxHighlighting(studioHighlightStyle, { fallback: true }),
        keymap.of([
          ...(options.onSubmit === undefined ? [] : [{ key: "Mod-Enter", run: () => { options.onSubmit!(); return true; } }]),
          ...defaultKeymap, ...historyKeymap, indentWithTab
        ]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ "aria-label": options.label, "data-testid": "code-editor-input" }),
        EditorView.updateListener.of((update) => { if (update.docChanged) options.onChange(update.state.doc.toString()); }),
        editorTheme("60vh")
      ]
    })
  });
  return { text: () => view.state.doc.toString(), focus: () => view.focus(), destroy: () => view.destroy() };
}
