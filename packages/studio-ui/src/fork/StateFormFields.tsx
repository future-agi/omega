// The labelled fields of a step's state (state-form.ts): a text area for words, a number box, a true/false choice, and
// a small JSON box for a list or an object. Every change reports the step's whole output and the first problem. Long
// values wrap and the boxes grow with them (fork.css); the field in focus stays above the form's sticky Fork bar. A
// state value is data, not prose: no spellcheck.

import { useRef, type ReactElement } from "react";
import { useKeepFieldAboveBar } from "./keep-above-bar.js";
import { fieldProblem, type FormField } from "./state-form.js";

export function StateFormFields({ fields, disabled, onField, idPrefix = "state-form" }: {
  readonly fields: readonly FormField[]; readonly disabled: boolean; readonly onField: (key: string, text: string) => void;
  /** Starts the ids of the fields' problem lines, so each is unique on the page. */
  readonly idPrefix?: string;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useKeepFieldAboveBar(root);
  if (fields.length === 0) return <p className="muted" data-testid="state-form-empty">This step has no values of its own to edit. Edit as JSON shows everything it holds.</p>;
  return <div className="state-form" data-testid="state-form" ref={root}>
    {fields.map((field, index) => {
      const problem = fieldProblem(field), problemId = `${idPrefix}-${index}-problem`, labelId = `${idPrefix}-${index}-label`;
      // Each box is named by its words (an agent step's output), else its key, and "(JSON)" for a list or an object, "(count)"
      // for a number that has words; also where a wrapping label is not read. Words keep the key as the label's title.
      const common = { disabled, spellCheck: false, "aria-labelledby": labelId, "aria-invalid": problem !== undefined, ...(problem === undefined ? {} : { "aria-describedby": problemId }), "data-testid": `state-field-${field.key}` } as const;
      return <div className="state-form-field" key={field.key}>
        <label className="state-form-label" {...(field.label === undefined ? {} : { title: field.key })}>
          <span id={labelId}>{field.label ?? field.key}{field.kind === "json" && <span className="muted"> (JSON)</span>}
            {field.kind === "number" && field.label !== undefined && <span className="muted"> (count)</span>}</span>
        {field.kind === "boolean"
          ? <select className="select" {...common} value={field.text} onChange={(event) => onField(field.key, event.target.value)}><option value="true">True</option><option value="false">False</option></select>
          : field.kind === "number"
            ? <input className="input text-field" {...common} type="text" inputMode="decimal" value={field.text} onChange={(event) => onField(field.key, event.target.value)} />
            : <textarea className={field.kind === "json" ? "json-field" : "input text-field state-form-text"} {...common} rows={field.kind === "json" ? 3 : 2} value={field.text}
              onChange={(event) => onField(field.key, event.target.value)} />}
        </label>
        {problem !== undefined && <p className="form-problem" role="alert" id={problemId}>{problem}</p>}
      </div>;
    })}
  </div>;
}
