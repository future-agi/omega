// Context uses the run input's form, but keeps the preset's JSON text as the save boundary.
// Values the form cannot show exactly stay raw; an invalid edit never saves an older value.
import { useMemo, useState, type ReactElement } from "react";
import { atPath, formFromSchema, type FormField } from "../input/form-schema.js";
import { draftFromValue, emptyDraft, formValue, setDraft, type Draft, type FieldProblem } from "../input/form-value.js";
import { SchemaForm } from "../input/SchemaForm.js";
import type { Json } from "../state/json-patch.js";
import { contextLabel } from "./required-context.js";
import "../input/input.css";

interface ContextFieldsProps {
  readonly schema: Record<string, unknown>;
  readonly value: string;
  readonly onChange: (text: string, problem?: string) => void;
  /** Required names a save found empty: each field says "Fill in <field>." */
  readonly missing?: readonly string[] | undefined;
}
const ROOT = "/preset-context";

export function ContextFields({ schema, value, onChange, missing = [] }: ContextFieldsProps): ReactElement {
  const field = useMemo(() => {
    const parsed = formFromSchema(schema);
    return parsed.ok && parsed.field.kind === "object" && !hasRequiredInOptionalObject(parsed.field) && !requiresUndeclared(schema)
      ? atPath(requiredLabels(parsed.field), ROOT) : undefined;
  }, [schema]);
  const [draft, setDraftState] = useState<Draft | undefined>(() => field === undefined ? undefined : fromText(field, value));
  const [mode, setMode] = useState<"form" | "raw">(draft === undefined ? "raw" : "form");
  const [problems, setProblems] = useState<readonly FieldProblem[]>([]);
  const [problem, setProblem] = useState<string | undefined>();
  const switchMode = () => {
    if (mode === "form") {
      if (problems.length > 0) { setProblem("Fix the marked fields before switching to JSON so no edits are lost."); return; }
      setMode("raw");
    } else if (field !== undefined) {
      const next = fromText(field, value);
      if (next === undefined) { setProblem("The form cannot show this context exactly; keep editing it as JSON."); return; }
      setDraftState(next);
      setMode("form");
    }
    setProblem(undefined);
  };
  return (
    <section className="preset-field" aria-label="Context" data-testid="preset-context-editor" data-mode={mode}>
      <div className="preset-version-line"><span>Context</span>
        {field !== undefined && <button type="button" className="link-button" data-testid="preset-context-mode" onClick={switchMode}>
          {mode === "form" ? "Raw JSON" : "Form"}
        </button>}
      </div>
      {Object.hasOwn(schema, "description") && typeof schema.description === "string" && <p className="field-about">{schema.description}</p>}
      {mode === "form" && field !== undefined && draft !== undefined
        ? <SchemaForm field={field} draft={{ "preset-context": draft }} readOnly={false}
          problems={new Map([...missing.map((name) => [`${ROOT}/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`, `Fill in ${contextLabel(schema, name)}.`] as const),
            ...problems.map((item) => [item.path, item.message] as const)])}
          onChange={(path, next) => {
            const updated = setDraft(draft, path.slice(ROOT.length), next);
            const result = formValue(field, updated);
            setDraftState(updated);
            setProblems(result.ok ? [] : result.problems);
            setProblem(undefined);
            onChange(result.ok ? JSON.stringify(result.value, null, 2) : value, result.ok ? undefined : result.problems[0]?.message);
          }} />
        : <label className="preset-field"><span className="quiet">Context JSON, checked against the agent's context schema</span>
          <textarea className="chat-field preset-json" rows={3} value={value} placeholder="{}" data-testid="preset-context"
            onChange={(event) => { setProblem(undefined); onChange(event.target.value); }} />
        </label>}
      {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
      {mode === "raw" && missing.length > 0 && <p className="form-problem" role="alert">{`Fill in ${missing.map((name) => contextLabel(schema, name)).join(", ")}.`}</p>}
    </section>
  );
}

function fromText(field: FormField, text: string): Draft | undefined {
  if (text.trim() === "") return emptyDraft(field);
  try { return draftFromValue(field, JSON.parse(text) as Json); } catch { return undefined; }
}

/** The shared form validates descendants even when their optional object is absent. Keep those shapes raw. */
function hasRequiredInOptionalObject(field: FormField, optionalObject = false): boolean {
  if (field.kind === "list") return hasRequiredInOptionalObject(field.item, optionalObject);
  return field.kind === "object" && field.properties.some((property) =>
    (optionalObject && property.required)
    // An optional list with minItems would be drafted with empty required items, so keep it in raw JSON too.
    || (!property.required && property.field.kind === "list" && (property.field.minItems ?? 0) > 0)
    || hasRequiredInOptionalObject(property.field,
      optionalObject || (!property.required && property.field.kind === "object")));
}

/** SchemaForm already labels optional fields; explicitly mark required context fields too. */
function requiredLabels(field: FormField): FormField {
  if (field.kind === "object") return { ...field, properties: field.properties.map((property) => ({ ...property,
    field: { ...requiredLabels(property.field), title: `${property.field.title}${property.required ? " (required)" : ""}` }
  })) };
  if (field.kind === "list") return { ...field, item: requiredLabels(field.item) };
  return field;
}

/** A required name with no declared property has no field, so the form could never supply it. Keep that schema raw.
 *  Mirrors the form's own reading: an enum or const is one choice kept whole, and only objects carry required names. */
function requiresUndeclared(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return false;
  const node = schema as Record<string, unknown>;
  if (Array.isArray(node.enum) || node.const !== undefined) return false;
  const type = node.type ?? (node.properties !== undefined ? "object" : undefined);
  if (type === "array") return Object.hasOwn(node, "items") && requiresUndeclared(node.items);
  if (type !== "object") return false;
  const declared = Object.hasOwn(node, "properties") && typeof node.properties === "object" && node.properties !== null && !Array.isArray(node.properties)
    ? node.properties as Record<string, unknown> : {};
  if (Object.hasOwn(node, "required") && Array.isArray(node.required)
    && node.required.some((name) => typeof name === "string" && !Object.hasOwn(declared, name))) return true;
  return Object.values(declared).some(requiresUndeclared);
}
