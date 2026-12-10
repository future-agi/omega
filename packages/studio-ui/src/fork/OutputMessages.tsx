// A message list in the fork editor (output-form.ts): one labelled text box per message, named by its place and role.
// The field in focus stays above the form's sticky Fork bar, as in the state form (StateFormFields.tsx). A message is
// data, not prose: no spellcheck.

import { useId, useRef, type ReactElement } from "react";
import { useKeepFieldAboveBar } from "./keep-above-bar.js";
import type { MessageField } from "./output-form.js";

export function OutputMessages({ messages, onMessage, more }: {
  readonly messages: readonly MessageField[]; readonly onMessage: (index: number, text: string) => void;
  /** Whether the messages hold more than their role and text (View as JSON shows it). */
  readonly more: boolean;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const ids = useId();
  useKeepFieldAboveBar(root);
  return <div className="state-form" data-testid="fork-messages" ref={root}>
    {messages.map((message, index) => {
      const labelId = `${ids}-message-${index}`;
      return <div className="state-form-field" key={index}>
        <label className="state-form-label">
          <span id={labelId}>{message.label}</span>
          <textarea className="input text-field state-form-text" rows={2} spellCheck={false} aria-labelledby={labelId} value={message.text}
            data-testid={`fork-message-${index}`} onChange={(event) => onMessage(index, event.target.value)} />
        </label>
      </div>;
    })}
    {more && <p className="muted" data-testid="fork-messages-more">View as JSON shows each message's other values.</p>}
  </div>;
}
