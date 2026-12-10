// A value in Pretty or JSON (LG-089), and the small two-way switch that picks such a presentation: one
// concern. Both views show the same value read once; switching never asks the server again. JSON is the
// value as indented text; a value over 256 KB stays folded in either view until asked for.

import type { ReactElement } from "react";
import { LARGE_VALUE_BYTES, SafeText, valueText } from "../render/SafeText.js";
import type { Json } from "./json-patch.js";
import { PrettyValue } from "./PrettyValue.js";

export type ValueMode = "pretty" | "json";

export interface ValueViewProps {
  readonly value: unknown;
  readonly mode: ValueMode;
  readonly testId?: string;
  readonly empty?: string;
}

export function ValueView({ value, mode, testId, empty }: ValueViewProps): ReactElement {
  const large = new TextEncoder().encode(valueText(value)).byteLength > LARGE_VALUE_BYTES;
  if (mode === "json" || large || value === undefined || value === "") {
    return <SafeText value={value} {...(testId === undefined ? {} : { testId })} {...(empty === undefined ? {} : { empty })} />;
  }
  return <PrettyValue value={value as Json} {...(testId === undefined ? {} : { testId })} />;
}

export interface SwitchOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export interface TwoWaySwitchProps<T extends string> {
  /** What the switch chooses, for assistive technology ("View", "Detail"). */
  readonly label: string;
  readonly options: readonly [SwitchOption<T>, SwitchOption<T>];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly testId: string;
}

/** Two pressed-or-not buttons in one quiet group; not tabs, so a panel keeps its tab count. */
export function TwoWaySwitch<T extends string>({ label, options, value, onChange, testId }: TwoWaySwitchProps<T>): ReactElement {
  return (
    <div className="switch" role="group" aria-label={label} data-testid={testId} data-value={value}>
      {options.map((option) => (
        <button
          key={option.value} type="button" className="switch-option" aria-pressed={option.value === value}
          onClick={() => onChange(option.value)} data-testid={`${testId}-${option.value}`}
        >{option.label}</button>
      ))}
    </div>
  );
}

export const VIEW_OPTIONS: readonly [SwitchOption<ValueMode>, SwitchOption<ValueMode>] = [
  { value: "pretty", label: "Pretty" }, { value: "json", label: "JSON" }
];
