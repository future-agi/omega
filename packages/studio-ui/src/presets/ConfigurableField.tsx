// A LangGraph bridge entry's `configurable` values in the settings editor (LangGraph Studio's assistant config, as JSON
// when the graph declares no schema for them): one free-form JSON object box. What stops it saving is said under it, in
// the server's words (an object of at most 64 KiB, without reserved keys such as thread_id).
import type { ReactElement } from "react";

interface ConfigurableFieldProps {
  readonly value: string;
  readonly problem: string | undefined;
  readonly onChange: (text: string) => void;
}

export function ConfigurableField({ value, problem, onChange }: ConfigurableFieldProps): ReactElement {
  // One settings editor is open at a time (the sheet), so a fixed id is unique on the page.
  const reason = "preset-configurable-problem";
  return (
    <section className="preset-field" aria-label="Configurable" data-testid="preset-configurable-editor">
      <label className="preset-field"><span>Configurable</span>
        <span className="quiet">JSON object the graph reads as config["configurable"], such as a model or user_id</span>
        <textarea className="chat-field preset-json" rows={3} value={value} placeholder="{}" data-testid="preset-configurable"
          aria-invalid={problem !== undefined} {...(problem === undefined ? {} : { "aria-describedby": reason })} onChange={(event) => onChange(event.target.value)} />
      </label>
      {problem !== undefined && <p id={reason} className="form-problem" role="alert" data-testid="preset-configurable-problem">{problem}</p>}
    </section>
  );
}
