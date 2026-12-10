export const A2A_RUN_METADATA_KEY = "a2aTask";

type MetadataResult = { ok: true; metadata: Record<string, unknown> | undefined } |
  { ok: false; reason: string };
const plain = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
};
const invalid = (): never => { throw new Error("Invalid metadata"); };
// Read data descriptors, not getters; never resolve a field through its prototype.
function ownValue(value: object, key: string, enumerable = true): unknown {
  if (!Object.hasOwn(value, key)) return invalid();
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || (enumerable && !descriptor.enumerable) || !Object.hasOwn(descriptor, "value")) return invalid();
  return descriptor.value;
}

/** JSON object containers are null-prototype copies; arrays retain their JSON array shape. */
export function a2aRunMetadata(requestMetadata: unknown): MetadataResult {
  if (requestMetadata === undefined) return { ok: true, metadata: undefined };
  try {
    if (!plain(requestMetadata)) return invalid();
    let bytes = 0;
    const encoder = new TextEncoder();
    const charge = (size: number) => {
      bytes += size;
      if (bytes > 16384) throw new Error("Metadata exceeds 16384 bytes");
    };
    const token = (value: string | number | boolean | null) => charge(encoder.encode(JSON.stringify(value)).length);
    const copy = (value: unknown, depth: number): unknown => {
      if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) { token(value); return value; }
      if (typeof value !== "object") return invalid();
      // The root is container level one. Scalar leaves do not add a container level.
      if (depth > 8) throw new Error("Metadata exceeds depth 8");
      const array = Array.isArray(value);
      if (array ? Object.getPrototypeOf(value) !== Array.prototype : !plain(value)) return invalid();
      const keys = Reflect.ownKeys(value).filter((key) => !(array && key === "length"));
      charge(2 + Math.max(0, keys.length - 1)); // Brackets/braces and commas.
      if (array) {
        const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
        if (keys.length !== length) return invalid(); // Sparse arrays and extra properties are not JSON arrays.
        const result: unknown[] = [];
        for (let i = 0; i < length; i++) result.push(copy(ownValue(value, String(i)), depth + 1));
        return result;
      }
      const result: Record<string, unknown> = Object.create(null);
      for (const key of keys) {
        if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key)) return invalid();
        token(key); charge(1); // Quoted key and colon.
        result[key] = copy(ownValue(value, key), depth + 1);
      }
      return result;
    };
    const metadata: Record<string, unknown> = Object.create(null);
    metadata[A2A_RUN_METADATA_KEY] = copy(requestMetadata, 1);
    return { ok: true, metadata };
  } catch {
    return { ok: false, reason: "Metadata must be a JSON object within depth 8 and 16384 bytes" };
  }
}

/** Only the A2A namespace is public here; malformed or unreadable stored values are omitted. */
export function taskMetadata(runMetadata: unknown): Record<string, unknown> | undefined {
  try {
    if (runMetadata === null || typeof runMetadata !== "object" || Array.isArray(runMetadata) ||
      !Object.hasOwn(runMetadata, A2A_RUN_METADATA_KEY)) return undefined;
    const value = ownValue(runMetadata, A2A_RUN_METADATA_KEY, false);
    if (!plain(value)) return undefined;
    const result = a2aRunMetadata(value);
    return result.ok && result.metadata !== undefined
      ? ownValue(result.metadata, A2A_RUN_METADATA_KEY) as Record<string, unknown> : undefined;
  } catch { return undefined; }
}
