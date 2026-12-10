// Chat's bar: Run settings' Reasoning effort as one select (RunOptionsSheet.tsx keeps the sheet). A small module of its
// own, so the chat page loads the picker without the sheet (the sheet is a chunk: run-options-sheet-menu.ts).

import type { ReactElement } from "react";
import type { StudioReasoningEffort } from "@omega/studio-protocol/client";
import { REASONING_EFFORT_CHOICES, REASONING_EFFORT_HELP, REASONING_EFFORT_LABEL } from "./run-options.js";

export interface ReasoningEffortPickerProps {
  readonly id: string;
  /** Whether the run's model takes a reasoning effort (run-options.ts sendsReasoningEffort); nothing is shown otherwise. */
  readonly shown: boolean;
  readonly value: StudioReasoningEffort | undefined;
  readonly onChange: (next: StudioReasoningEffort | undefined) => void;
}

/** Chat's bar: Run settings' Reasoning effort as one select, with the same choices and help; "Not set" sends none. */
export function ReasoningEffortPicker({ id, shown, value, onChange }: ReasoningEffortPickerProps): ReactElement | null {
  if (!shown) return null;
  return (
    <div className="preset-picker effort-picker" data-testid="chat-reasoning-effort-wrap">
      <label className="quiet" htmlFor={id}>{REASONING_EFFORT_LABEL}</label>
      <select id={id} className="preset-select" data-testid="chat-reasoning-effort" aria-describedby={`${id}-help`} title={REASONING_EFFORT_HELP}
        value={value ?? ""} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value as StudioReasoningEffort)}>
        {REASONING_EFFORT_CHOICES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
      </select>
      <small id={`${id}-help`} className="sr-only">{REASONING_EFFORT_HELP}</small>
    </div>
  );
}
