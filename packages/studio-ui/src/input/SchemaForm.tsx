// The input form built from an entry's declared JSON Schema (UX spec §4.5, LG-028): a labelled control per
// field (text, number, a box for true or false, a choice from an enum), a group per nested object, and a
// list with Add item and Remove for arrays. Each control is identified by the pointer of the value it fills,
// and a problem shows under the field it concerns. Optional fields say so; nothing is greyed out. In the composer
// (`collapseOptional`, STUDIO-10X §6.4) the top level's optional fields wait behind "+ N optional", so a form at rest
// asks only for what the agent needs; one that holds a value of its own (typed, or recalled from the last input) or a
// problem is never hidden, and a form that needs nothing shows them all.

import { useRef, useState, type ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import { atPath, type FormField } from "./form-schema.js";
import { draftAt, emptyDraft, formatRemark, type Draft } from "./form-value.js";

export interface SchemaFormProps {
  readonly field: FormField;
  readonly draft: Draft;
  readonly onChange: (path: string, next: Draft) => void;
  readonly problems: ReadonlyMap<string, string>;
  readonly readOnly: boolean;
  /** The composer's form: the top level's optional fields wait behind "+ N optional" until asked for. */
  readonly collapseOptional?: boolean;
  /** A suffix on its ids, so two forms of one schema on a page each label their own controls. */
  readonly idScope?: string;
  /** An answer form: the fields it needs say "(required)" beside the label and carry aria-required. */
  readonly markRequired?: boolean;
}

export const fieldId = (path: string) => `input-field${path.replace(/[^A-Za-z0-9]/g, "-")}`;

export function SchemaForm(props: SchemaFormProps): ReactElement {
  const { field } = props;
  if (field.kind === "object") return <ObjectFields {...props} field={field} />;
  return <div className="form-fields"><Field {...props} required /></div>;
}

/** Whether an optional field must show: it holds something other than its empty value, or has a problem. */
export function optionalShown(field: FormField, draft: Draft, problems: ReadonlyMap<string, string>): boolean {
  if ([...problems.keys()].some((path) => path === field.path || path.startsWith(`${field.path}/`))) return true;
  return JSON.stringify(draftAt(draft, field.path)) !== JSON.stringify(emptyDraft(field));
}

function ObjectFields(props: SchemaFormProps & { readonly field: Extract<FormField, { kind: "object" }> }): ReactElement {
  const { field, draft, problems, collapseOptional = false } = props;
  const [more, setMore] = useState(false);
  // A field once shown stays shown while this form lives: clearing a recalled value never makes it vanish under the cursor.
  const kept = useRef(new Set<string>());
  for (const property of field.properties) if (!property.required && optionalShown(property.field, draft, problems)) kept.current.add(property.key);
  const optional = field.properties.filter((property) => !property.required).length;
  const folds = collapseOptional && optional < field.properties.length;
  const hidden = folds && !more
    ? field.properties.filter((property) => !property.required && !kept.current.has(property.key)) : [];
  return (
    <div className="form-fields">
      {field.properties.filter((property) => !hidden.includes(property))
        .map((property) => <Field key={property.key} {...props} field={property.field} required={property.required} />)}
      {folds && (hidden.length > 0 || more) && (
        <button type="button" className="text-button form-optional-toggle" aria-expanded={more} data-testid="form-optional-toggle"
          onClick={() => setMore(!more)}>
          {more ? `Hide ${optional} optional` : `+ ${hidden.length} optional`}
        </button>
      )}
    </div>
  );
}

function Field(props: SchemaFormProps & { readonly required: boolean; readonly listItem?: boolean }): ReactElement {
  const { field, draft, onChange, problems, readOnly, required, listItem, idScope = "" } = props;
  // A yes/no field is valid unchecked, so it is never marked.
  const marked = props.markRequired === true && required && listItem !== true && field.kind !== "boolean";
  const value = draftAt(draft, field.path);
  const id = fieldId(field.path) + idScope;
  const problem = problems.get(field.path);
  // Said once the field is left, not at each key of a date being typed; Run goes on with the value as it is.
  const [typing, setTyping] = useState(false);
  const remark = field.kind === "text" && !typing && problem === undefined && typeof value === "string" ? formatRemark(field.rules, value) : undefined;
  const leaves = { onFocus: () => setTyping(true), onBlur: () => setTyping(false) };
  const asJson = field.kind === "json" ? `Write this one as JSON: its schema ${field.reason}.` : undefined;
  const described = [field.description === undefined && asJson === undefined ? "" : `${id}-about`, problem === undefined ? "" : `${id}-problem`, remark === undefined ? "" : `${id}-remark`].filter(Boolean).join(" ");
  const common = {
    id, "data-field": field.path, "aria-invalid": problem !== undefined, ...(marked ? { "aria-required": true } : {}),
    ...(described === "" ? {} : { "aria-describedby": described })
  } as const;
  const notes = (
    <>
      {(field.description !== undefined || asJson !== undefined) && <span id={`${id}-about`} className="field-about">{[field.description, asJson].filter(Boolean).join(" ")}</span>}
      {problem !== undefined && <span id={`${id}-problem`} className="form-problem" role="alert">{problem}</span>}
      {remark !== undefined && <span id={`${id}-remark`} className="field-about" role="status">This {remark}. It is sent as it is.</span>}
    </>
  );
  const requiredWord = marked ? <span className="field-required"> (required)</span> : null;
  const label = <label htmlFor={id} className="field-label">{field.title}{requiredWord}{!required && <span className="field-optional"> (optional)</span>}</label>;
  // A long or multi-line text is edited in a box that keeps its lines (calm rule 15: never cut a value someone judges);
  // the choice is made once, so typing never swaps the control under the cursor.
  const [box] = useState(() => field.kind === "text" && (field.multiline || (typeof value === "string" && value.includes("\n")) ||
    /(?:content|note|message|prompt|description)/i.test(field.title) || /(?:\/content|\/note|\/message|\/prompt|\/description)$/.test(field.path)));
  switch (field.kind) {
    case "text":
      if (box) {
        const lines = typeof value === "string" ? value.split("\n").length : 1;
        return (
          <div className="field">
            {label}
            <textarea {...common} className="text-field text-box" rows={Math.min(8, Math.max(3, lines + 1))} value={typeof value === "string" ? value : ""}
              readOnly={readOnly} spellCheck={false} {...leaves} onChange={(event) => onChange(field.path, event.target.value)} />
            {notes}
          </div>
        );
      }
    // falls through: one line
    case "number":
      return (
        <div className="field">
          {label}
          <input {...common} className="text-field" type="text" inputMode={field.kind === "number" ? (field.integer ? "numeric" : "decimal") : undefined}
            value={typeof value === "string" ? value : ""} readOnly={readOnly} autoComplete="off" spellCheck={false} {...leaves}
            onChange={(event) => onChange(field.path, event.target.value)} />
          {notes}
        </div>
      );
    case "json":
      return (
        <div className="field">
          {label}
          <textarea {...common} className="json-field" rows={Math.min(8, Math.max(2, typeof value === "string" ? value.split("\n").length : 1))}
            value={typeof value === "string" ? value : ""} readOnly={readOnly} autoComplete="off" spellCheck={false}
            onChange={(event) => onChange(field.path, event.target.value)} />
          {notes}
        </div>
      );
    case "boolean":
      return (
        <div className="field field-check">
          <input {...common} type="checkbox" checked={value === true}
            onChange={(event) => { if (!readOnly) onChange(field.path, event.target.checked); }} />
          {label}
          {notes}
        </div>
      );
    case "choice":
      return (
        <div className="field">
          {label}
          <select {...common} className="select" value={typeof value === "string" ? value : ""}
            onChange={(event) => { if (!readOnly) onChange(field.path, event.target.value); }}>
            <option value="">Choose…</option>
            {field.options.map((option, index) => (
              <option key={index} value={String(index)}>{typeof option === "string" ? option : JSON.stringify(option)}</option>
            ))}
          </select>
          {notes}
        </div>
      );
    case "object":
      return (
        <fieldset className="field-group" data-field={field.path}>
          <legend className="field-label">{field.title}{requiredWord}{!required && <span className="field-optional"> (optional)</span>}</legend>
          {field.description !== undefined && <span className="field-about">{field.description}</span>}
          {field.properties.map((property) => <Field key={property.key} {...props} listItem={false} field={property.field} required={property.required} />)}
          {problem !== undefined && <span className="form-problem" role="alert">{problem}</span>}
        </fieldset>
      );
    case "list": {
      const items = Array.isArray(value) ? value : [];
      const canRemove = field.minItems === undefined || items.length > field.minItems;
      const canAdd = field.maxItems === undefined || items.length < field.maxItems;
      return (
        <fieldset className="field-group" data-field={field.path}>
          <legend className="field-label">{field.title}{requiredWord}{!required && <span className="field-optional"> (optional)</span>}</legend>
          {field.description !== undefined && <span className="field-about">{field.description}</span>}
          {items.map((_item, index) => (
            <div key={index} className="list-item" data-testid="list-item">
              <Field {...props} field={atPath(field.item, `${field.path}/${index}`)} required listItem />
              {canRemove && !readOnly && (
                <button type="button" className="icon-button" aria-label={`Remove ${field.title} item ${index + 1}`} data-testid="list-remove"
                  onClick={() => onChange(field.path, items.filter((_kept, at) => at !== index))}>
                  <Icon name="cross" size={14} />
                </button>
              )}
            </div>
          ))}
          {canAdd && !readOnly && (
            <button type="button" className="button" data-variant="secondary" data-testid="list-add" data-field={field.path}
              onClick={() => onChange(field.path, [...items, emptyDraft(atPath(field.item, `${field.path}/${items.length}`))])}>
              Add item
            </button>
          )}
          {problem !== undefined && <span className="form-problem" role="alert">{problem}</span>}
        </fieldset>
      );
    }
  }
}
