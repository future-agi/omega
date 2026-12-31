// Whether the JSON box's input fits what the run takes (one concern, pure): the hint and the check both come from the
// entry's declared input schema, or, for an Agent entry with none, from what its run does with the input (a string is
// its message; any other JSON is sent as one message, its JSON text: studio/src/chat/chat-app.ts).

import type { Json } from "../state/json-patch.js";
import type { InputSchema } from "./composer-shape.js";
import { formFromSchema, type FormField } from "./form-schema.js";
import { valueProblems, valueRemarks } from "./form-value.js";

/**
 * The declared schema as fields to check an input against; undefined with no schema, or one a form cannot read. `partial`: a
 * LangGraph graph starts with a part of its state, and its schema lists what its steps write as required too, so no field is asked for.
 */
export function schemaField(schema: InputSchema | null, partial = false): FormField | undefined {
  const form = schema === null ? undefined : formFromSchema(schema, true);
  if (form?.ok !== true) return undefined;
  const { field } = form;
  return partial && field.kind === "object" ? { ...field, properties: field.properties.map((property) => ({ ...property, required: false })) } : field;
}

/** The hint for a schema of fields: "Support takes an object with order_id, note (optional)." */
export function fieldsHint(agent: string, field: FormField | undefined): string | undefined {
  if (field?.kind !== "object") return undefined;
  return `${agent} takes an object with ${field.properties.map((item) => item.required ? item.key : `${item.key} (optional)`).join(", ")}.`;
}

/** What does not fit in a JSON text that parses, in words, before Run; undefined when it fits or is not JSON. */
export function fitProblem(agent: string, raw: string, plain: boolean, field: FormField | undefined): string | undefined {
  let value: Json;
  try { value = JSON.parse(raw) as Json; } catch { return undefined; }
  if (plain) {
    return typeof value === "string" ? undefined
      : `${agent} has no input fields: this is sent as one message, its JSON text. To ask something, write it in double quotes.`;
  }
  return field === undefined ? undefined : valueProblems(field, value).map((item) => item.message).join(" ") || undefined;
}

/** What looks odd in a JSON text that fits, in words: a date that is none. Run goes on with it. */
export function fitRemark(raw: string, field: FormField | undefined): string | undefined {
  if (field === undefined) return undefined;
  try { return valueRemarks(field, JSON.parse(raw) as Json).join(" ") || undefined; } catch { return undefined; }
}
