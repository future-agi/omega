import { StudioProtocolError } from "@omega/studio-protocol";

export type StoreIndex = false | readonly string[];

/**
 * `paths` (a LangGraph Store): fields are native index paths of 1 to 256 characters, dots and brackets allowed
 * (`metadata.title`, `memories[*].text`). Otherwise (the serve table): literal top-level names of at most 128 bytes.
 */
export function readStoreIndex(value: unknown, paths = false): StoreIndex {
  if (value === null || value === undefined) return ["$"];
  if (value === false) return false;
  if (!Array.isArray(value) || value.length > 32) {
    throw new StudioProtocolError("invalid_request", "Index must be null, false, or up to 32 field names.", 400);
  }
  const fields: string[] = [];
  for (const field of value) {
    if (typeof field !== "string" || field.length === 0) {
      throw new StudioProtocolError("invalid_request", "Index fields must be nonempty strings.", 400);
    }
    if (paths ? field.length > 256 : Buffer.byteLength(field) > 128 || /[.\[\]]/.test(field)) {
      throw new StudioProtocolError("invalid_request", paths ? "Index fields must have 1 to 256 characters."
        : "Index fields must have 1 to 128 bytes and no dots or brackets.", 400);
    }
    if (!fields.includes(field)) fields.push(field);
  }
  return fields;
}

export function storeIndexTexts(value: Record<string, unknown>, index: StoreIndex): string[] {
  if (index === false) return [];
  const texts: string[] = [];
  for (const field of index) {
    if (field !== "$" && !Object.hasOwn(value, field)) continue;
    const selected = field === "$" ? value : value[field];
    const text = typeof selected === "string" ? selected : JSON.stringify(selected);
    if (text !== undefined) texts.push(text);
  }
  return texts;
}
