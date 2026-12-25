// The field for a key on every card and sheet that asks for one: masked, with Show beside it, so a pasted link, token or
// provider key can be checked by eye (the button reads Hide while it is shown). The caller popover has its own row for it.

import { forwardRef, useState, type InputHTMLAttributes } from "react";
import "./key-field.css";

export interface KeyFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  readonly id: string;
  readonly "data-testid": string;
}

export const KeyField = forwardRef<HTMLInputElement, KeyFieldProps>(
  function KeyField(input, field) {
    const [shown, setShown] = useState(false);
    return (
      <span className="key-field">
        <input
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          {...input}
          ref={field}
          type={shown ? "text" : "password"}
        />
        <button
          type="button"
          className="key-field-show"
          aria-controls={input.id}
          aria-pressed={shown}
          disabled={input.disabled}
          data-testid={`${input["data-testid"]}-show`}
          onClick={() => setShown(!shown)}
        >
          {shown ? "Hide" : "Show"}
        </button>
      </span>
    );
  },
);
