import { ownField } from "../own-fields.js";

/** A declared record container, never one supplied by Object.prototype or an array/primitive. */
export function backgroundObjectField<T extends object, K extends keyof T>(
  value: T | undefined,
  key: K,
): Extract<T[K], object> | undefined {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = ownField(value, key);
  return field !== null && typeof field === "object" && !Array.isArray(field)
    ? field as Extract<T[K], object>
    : undefined;
}

/** A declared list, snapshotted without inherited numeric entries. */
export function backgroundArrayField(value: unknown, key: PropertyKey): readonly unknown[] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = ownField(value, key);
  if (!Array.isArray(field)) return undefined;
  const length = ownField(field, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return undefined;
  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (Object.hasOwn(field, index)) items.push(ownField(field, index));
  }
  return items;
}
