// The fork editor's CodeMirror 6 view: one concern, loaded only by `import()` (JsonEditor.tsx), so esbuild puts it and
// CodeMirror in their own chunk and the page loads them only when an output is edited. The style CodeMirror writes is
// given the page's CSP nonce (`EditorView.cspNonce`), so it applies under the page's policy with nothing inline allowed.

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { jsonLanguage } from "./json-language.js";
import { watchFieldAboveBar } from "./keep-above-bar.js";
import { editorTheme } from "../editor/editor-theme.js";

export interface MountedJsonEditor {
  readonly text: () => string;
  readonly focus: () => void;
  readonly destroy: () => void;
}

export function mountJsonEditor(parent: HTMLElement, doc: string, options: {
  readonly nonce: string; readonly label: string; readonly onChange: (text: string) => void;
}): MountedJsonEditor {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        EditorView.cspNonce.of(options.nonce),
        lineNumbers(),
        history(),
        indentOnInput(),
        bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        jsonLanguage,
        // Long strings wrap at word boundaries instead of scrolling sideways (a phone is 390 px wide).
        EditorView.lineWrapping,
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.contentAttributes.of({ "aria-label": options.label, "data-testid": "fork-editor-input" }),
        EditorView.updateListener.of((update) => { if (update.docChanged) options.onChange(update.state.doc.toString()); }),
        editorTheme("min(320px, 45vh)")
      ]
    })
  });
  // In a fork form, the line being edited stays above the form's sticky Fork bar.
  const unwatch = watchFieldAboveBar(parent);
  return { text: () => view.state.doc.toString(), focus: () => view.focus(), destroy: () => { unwatch(); view.destroy(); } };
}
