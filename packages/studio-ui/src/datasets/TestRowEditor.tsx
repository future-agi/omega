// A test's input and reference output in the JSON editor: one concern, shared by "Keep as a test" (the turn, edited
// before it is kept) and a kept test's Edit. Each field is the page's JSON editor (fork/JsonEditor), prefilled with the
// value written out; a blank reference output means none (null). What the text reads as, or why it cannot be read, is
// worked out here, as is whether it differs from what it started as (the same JSON written differently does not).

import type { ReactElement } from "react";
import type { JsonValue } from "@omega/studio-protocol";
import { JsonEditor } from "../fork/JsonEditor.js";
import "../fork/fork.css";

export interface TestRowText {
  readonly input: string;
  readonly output: string;
}

export interface TestRowValue {
  readonly input: JsonValue;
  readonly output: JsonValue | null;
}

/** JSON as the editor holds it; numbers must be finite. */
export function parseTestJson(text: string): JsonValue {
  return JSON.parse(text, (_key: string, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Numbers must be finite.");
    return value;
  }) as JsonValue;
}

/** A test's values as the editor first shows them: written out, a missing reference as a blank field. */
export function testRowText(value: TestRowValue): TestRowText {
  return { input: JSON.stringify(value.input, null, 2), output: value.output === null ? "" : JSON.stringify(value.output, null, 2) };
}

/** What the text reads as, or why it cannot be read (in words). */
export function readTestRow(text: TestRowText): { readonly value: TestRowValue } | { readonly problem: string } {
  if (text.input.trim() === "") return { problem: "Input is required. Enter valid JSON." };
  let input: JsonValue;
  try { input = parseTestJson(text.input); } catch { return { problem: "Input must be valid JSON with finite numbers." }; }
  if (text.output.trim() === "") return { value: { input, output: null } };
  try { return { value: { input, output: parseTestJson(text.output) } }; }
  catch { return { problem: "Reference output must be valid JSON with finite numbers, or leave it blank." }; }
}

/** Whether two JSON values are the same, whatever order their keys were written in. */
export function sameJson(a: JsonValue | null, b: JsonValue | null): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: JsonValue | null): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, JsonValue>)[key]!)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export interface TestRowEditorProps {
  readonly initial: TestRowText;
  readonly change: (update: (text: TestRowText) => TestRowText) => void;
  /** Whether the input field takes the focus when it opens (not when another field already has it). */
  readonly focus?: boolean;
}

/** The two fields; the text each holds is reported on every change. Made once with its first text (key it to remake). */
export function TestRowEditor({ initial, change, focus = true }: TestRowEditorProps): ReactElement {
  return (
    <div className="test-row-editor">
      <p className="field-label">Input (JSON)</p>
      <JsonEditor initial={initial.input} label="Test input" autoFocus={focus} onChange={(input) => change((text) => ({ ...text, input }))} />
      <p className="field-label">Reference output (JSON, optional)</p>
      <JsonEditor initial={initial.output} label="Reference output" autoFocus={false} onChange={(output) => change((text) => ({ ...text, output }))} />
      <p className="quiet">Leave the reference output blank to keep the test without one.</p>
    </div>
  );
}
