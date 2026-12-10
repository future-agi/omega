// The fork editor's JSON field: one concern. CodeMirror is loaded with `import()` the first time the editor opens
// (its own chunk), and given the page's CSP nonce, read from the page's own script (its `nonce` property: browsers hide
// the attribute). Until it has loaded the field says so; if it cannot load, a plain text area takes its place and says
// why, so an edit is never lost. The text it holds is reported on every change. Long lines wrap (codemirror.ts), and in
// a fork form the line being edited stays above the form's sticky Fork bar (codemirror.ts, so that code loads with it).

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { MountedJsonEditor } from "./codemirror.js";

export interface JsonEditorProps {
  readonly initial: string;
  readonly label: string;
  readonly onChange: (text: string) => void;
  /** Whether the editor takes the focus once it has loaded (default: it does). */
  readonly autoFocus?: boolean;
  /** Whether the text holds a value the form refuses, and the id of the line that says why. */
  readonly invalid?: boolean;
  readonly describedBy?: string | undefined;
}

/** The nonce the server gave this page's scripts. */
export function pageNonce(): string {
  const script = document.querySelector<HTMLScriptElement>("script[nonce]");
  return script?.nonce || script?.getAttribute("nonce") || "";
}

export function JsonEditor({ initial, label, onChange, autoFocus = true, invalid = false, describedBy }: JsonEditorProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  const [state, setState] = useState<"loading" | "ready" | "fallback">("loading");
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    let editor: MountedJsonEditor | undefined;
    let live = true;
    import("./codemirror.js").then(({ mountJsonEditor }) => {
      if (!live || host.current === null) return;
      editor = mountJsonEditor(host.current, initial, { nonce: pageNonce(), label, onChange: (text) => changed.current(text) });
      setState("ready");
      if (autoFocus) editor.focus();
    }, (error: unknown) => {
      if (!live) return;
      setProblem(error instanceof Error ? error.message : String(error));
      setState("fallback");
    });
    return () => { live = false; editor?.destroy(); };
    // The editor is made once with its first text; later text is its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The code editor's text area says whether its value is refused, and where the reason is.
  useEffect(() => {
    const field = host.current?.querySelector?.(".cm-content");
    if (field === null || field === undefined) return;
    field.setAttribute("aria-invalid", String(invalid));
    if (describedBy === undefined) field.removeAttribute("aria-describedby"); else field.setAttribute("aria-describedby", describedBy);
  }, [state, invalid, describedBy]);
  return (
    <div className="fork-editor" data-testid="fork-editor" data-state={state}>
      {state === "loading" && <p className="muted" aria-busy="true">Loading the editor…</p>}
      <div ref={host} hidden={state !== "ready"} />
      {state === "fallback" && (
        <>
          <p className="muted">The code editor could not load ({problem}); edit the JSON here instead.</p>
          <textarea className="fork-textarea" defaultValue={initial} aria-label={label} aria-invalid={invalid} aria-describedby={describedBy} spellCheck={false} data-testid="fork-editor-input"
            onChange={(event) => changed.current(event.target.value)} rows={12} />
        </>
      )}
    </div>
  );
}
