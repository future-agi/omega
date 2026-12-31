// The input panel before a run (UX spec §4.5): a form built from the entry's declared `inputSchema`
// (LG-028), with "Raw JSON" one click away; Raw JSON alone when the entry declares no schema or one the
// form cannot show (LG-029). The input is checked here, before any request: a field to fix or JSON that
// does not parse shows inline and nothing is sent. ↑ and ↓ in the first field recall earlier inputs
// (LG-030). Run is the one primary action. Plain text in Raw JSON (a sentence) is named under the box as it is typed,
// with the sentence written as this entry's JSON; Run says the same; and when the form's one text field is a whole input,
// Switch to Form puts the sentence there (composer-shape.ts plainText).

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import type { PanelProps } from "../app/registry.js";
import { useLoad } from "../app/hooks.js";
import { PanelFrame } from "../run/PanelFrame.js";
import type { Json } from "../state/json-patch.js";
import { notJsonWhy, plainText, plainTextHint, textHome } from "./composer-shape.js";
import { formFromSchema, type FormField } from "./form-schema.js";
import { draftFromValue, draftValue, emptyDraft, formValue, setDraft, textPath, valueProblems, type Draft } from "./form-value.js";
import { jsonProblem, jsonProblemWords, lineRange } from "./json-problem.js";
import { rememberInput, useRecallList } from "./recall.js";
import { fieldId, SchemaForm } from "./SchemaForm.js";
import { useRecall } from "./useRecall.js";
import "./input.css";

type Mode = "form" | "raw";
interface Typed { readonly mode: Mode; readonly draft: Draft; readonly text: string }

export function InputPanel({ entryId, readOnly, onRun, runNote, close }: PanelProps): ReactElement {
  const schemas = useLoad(`schemas:${entryId}`, (api) => api.entrySchemas(entryId));
  if (schemas.state === "loading") {
    return <PanelFrame title="Input" close={close} testId="input-panel"><p className="muted">Loading the input…</p></PanelFrame>;
  }
  const declared = schemas.state === "ready" ? schemas.value.input : null;
  const form = declared === null ? undefined : formFromSchema(declared.schema, true);
  const note = schemas.state === "failed"
    ? `The entry's schemas could not be read (${schemas.message}), so its input is edited as JSON.`
    : declared === null
      ? "Add an inputSchema to omega.studio.json to get a form."
      : form !== undefined && !form.ok ? `This entry's inputSchema ${form.reason}, so its input is edited as JSON.` : undefined;
  return (
    <PanelFrame title="Input" close={close} testId="input-panel">
      <InputEditor key={entryId} entryId={entryId} field={form?.ok === true ? form.field : undefined} note={note}
        readOnly={readOnly} onRun={onRun} runNote={runNote} />
    </PanelFrame>
  );
}

interface EditorProps {
  readonly entryId: string;
  readonly field: FormField | undefined;
  readonly note: string | undefined;
  readonly readOnly: boolean;
  readonly onRun: (input: unknown) => void;
  readonly runNote: string | undefined;
}

function InputEditor({ entryId, field, note, readOnly, onRun, runNote }: EditorProps): ReactElement {
  const [mode, setMode] = useState<Mode>(field === undefined ? "raw" : "form");
  const [draft, setDraftState] = useState<Draft>(() => (field === undefined ? null : emptyDraft(field)));
  const recallTo = useRecallList(entryId);
  const [text, setText] = useState("{}");
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  const [problem, setProblem] = useState<string | undefined>();
  const formRef = useRef<HTMLFormElement>(null);
  const caret = useRef<"start" | "end" | undefined>(undefined);
  const clear = () => { setProblems(new Map()); setProblem(undefined); };
  // Where a sentence typed in Raw JSON goes, and the form's text field that takes it as it is. A form's example is a
  // sketch of the fields it asks for.
  const home = textHome(undefined, field, undefined, undefined);
  const textAt = field === undefined ? undefined : textPath(field);

  const show = useCallback((value: Json) => {
    const recalled = field === undefined ? undefined : draftFromValue(field, value);
    if (mode === "form" && recalled !== undefined) { setDraftState(recalled); clear(); return; }
    setMode("raw");
    setText(JSON.stringify(value, null, 2));
    clear();
  }, [field, mode]);
  const restore = useCallback((typed: Typed) => { setMode(typed.mode); setDraftState(typed.draft); setText(typed.text); clear(); }, []);
  const recall = useRecall<Typed>(entryId, show, restore);

  useEffect(() => { (formRef.current?.querySelector("input, select, textarea") as HTMLElement | null)?.focus(); }, [mode]);
  useEffect(() => {
    const area = formRef.current?.querySelector<HTMLTextAreaElement>("textarea");
    if (caret.current === undefined || area === null || area === undefined) return;
    const at = caret.current === "start" ? 0 : area.value.length;
    area.setSelectionRange(at, at);
    caret.current = undefined;
  }, [text]);

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (readOnly) return;
    let value: Json;
    if (mode === "form" && field !== undefined) {
      const result = formValue(field, draft);
      if (!result.ok) {
        setProblems(new Map(result.problems.map((item) => [item.path, item.message])));
        setProblem(`Fix ${result.problems.length === 1 ? "the field" : `${result.problems.length} fields`} marked above before running.`);
        document.getElementById(fieldId(result.problems[0]!.path))?.focus();
        return;
      }
      value = result.value;
    } else {
      try { value = JSON.parse(text) as Json; } catch (error) {
        // Said at the box, and the box takes focus back: the fix is typed there.
        setProblem(`That is not JSON: ${notJsonWhy(text, home, error)}`);
        formRef.current?.querySelector<HTMLElement>("#run-input")?.focus();
        return;
      }
      const wrong = field === undefined ? [] : valueProblems(field, value);
      if (wrong.length > 0) { setProblem(wrong.map((item) => item.message).join(" ")); return; }
    }
    clear();
    rememberInput(recallTo, value);
    onRun(value);
  };

  // A sentence in Raw JSON, put in the form's one text field as it is.
  const takeText = (said: string): boolean => {
    if (textAt === undefined) return false;
    setDraftState((current) => setDraft(current, textAt, said));
    setMode("form");
    clear();
    return true;
  };

  const switchMode = () => {
    if (field === undefined) return;
    if (mode === "form") { setText(JSON.stringify(draftValue(field, draft), null, 2)); setMode("raw"); clear(); return; }
    let value: Json;
    try { value = JSON.parse(text) as Json; } catch (error) {
      const said = plainText(text, true);
      if (said !== undefined && takeText(said)) return;
      setProblem(`That is not JSON: ${notJsonWhy(text, home, error)}`);
      return;
    }
    const shown = draftFromValue(field, value);
    if (shown === undefined) { setProblem("The form can't show this input exactly; keep editing it as JSON."); return; }
    setDraftState(shown);
    setMode("form");
    clear();
  };

  // ↑ ↓ in the first field (in Raw JSON: on its first or last line) recall earlier inputs.
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); return; }
    if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (target !== event.currentTarget.querySelector("input, select, textarea")) return;
    if (target instanceof HTMLTextAreaElement) {
      const lineBefore = target.value.slice(0, target.selectionStart).includes("\n");
      const lineAfter = target.value.slice(target.selectionEnd).includes("\n");
      if ((event.key === "ArrowUp" && lineBefore) || (event.key === "ArrowDown" && lineAfter)) return;
    }
    if (recall.step(event.key === "ArrowUp" ? "older" : "newer", { mode, draft, text })) {
      event.preventDefault();
      caret.current = event.key === "ArrowUp" ? "start" : "end";
    }
  };

  // Plain text in Raw JSON: named under the box as typed (not an alert: it would speak at every key); Run's problem takes
  // its place. The offer to put the sentence in the form stays beside whichever of the two shows.
  const typedText = mode === "raw" && !readOnly ? plainText(text) : undefined;
  const hint = problem === undefined && typedText !== undefined ? plainTextHint(typedText, home) : undefined;
  const offered = mode === "raw" && !readOnly && textAt !== undefined && (hint !== undefined || problem !== undefined) ? plainText(text, true) : undefined;
  const found = mode === "raw" && typedText === undefined ? jsonProblem(text) : undefined;
  const live = problem === undefined && found !== undefined && !found.unfinished ? jsonProblemWords(found) : undefined;
  const rawDescribed = problem !== undefined ? "run-input-problem" : live !== undefined ? "run-input-live" : hint !== undefined ? "run-input-hint" : undefined;

  return (
    <form ref={formRef} className="input-form" onSubmit={submit} onKeyDown={onKeyDown} noValidate data-testid="input-editor" data-mode={mode}
      data-ready="true">
      {mode === "form" && field !== undefined
        ? <SchemaForm field={field} draft={draft} problems={problems} readOnly={readOnly}
          onChange={(path, next) => { setDraftState((current) => setDraft(current, path, next)); recall.leave(); }} />
        : (
          <>
            <label htmlFor="run-input" className="field-label">Input (JSON)</label>
            <textarea
              id="run-input" className="json-field" spellCheck={false} rows={10} value={text} readOnly={readOnly}
              onChange={(event) => { setText(event.target.value); recall.leave(); if (problem !== undefined) setProblem(undefined); }}
              aria-invalid={rawDescribed !== undefined} aria-describedby={rawDescribed} data-testid="run-input"
            />
          </>
        )}
      {note !== undefined && <p className="quiet input-note" data-testid="input-note">{note}</p>}
      {recall.position >= 0 && (
        <p className="quiet input-note" aria-live="polite" data-testid="input-recall">
          Earlier input {recall.position + 1} of {recall.count}
        </p>
      )}
      {problem !== undefined
        ? <p key="problem" id="run-input-problem" className="form-problem" role="alert" data-testid="input-problem">{problem}</p>
        : live !== undefined ? <p key="live" id="run-input-live" className="form-problem" data-testid="input-json-live">{live}</p>
          : hint !== undefined && <p key="hint" id="run-input-hint" className="form-problem" data-testid="input-json-hint">{hint}</p>}
      {offered !== undefined && (
        <button type="button" className="link-button json-offer" data-testid="input-json-switch" onClick={() => takeText(offered)}>Switch to Form</button>
      )}
      <div className="input-actions">
        {!readOnly && <button type="submit" className="button" data-variant="primary" data-testid="run-submit">Run</button>}
        {field !== undefined && (
          <button type="button" className="link-button" onClick={switchMode} data-testid="input-mode">{mode === "form" ? "Raw JSON" : "Form"}</button>
        )}
      </div>
      {runNote !== undefined && <p className="quiet input-note" data-testid="run-note">{runNote}</p>}
    </form>
  );
}
