// What changed between two JSON values, field by field: one concern, pure. Each leaf has a path ("answer",
// "nodes.route.output.next", "items[2]"). A field present on one side only is one Added or Removed field holding
// its whole value; a value that changed kind (a list that became text) is one Changed field. Object key order does
// not matter. Own properties only, so a key named like a prototype member is an ordinary field.

export interface FieldChange {
  /** "" when the two values are not objects or lists. */
  readonly path: string;
  readonly kind: "Added" | "Removed" | "Changed" | "Unchanged";
  readonly before: unknown;
  readonly after: unknown;
}

const isContainer = (value: unknown): value is Record<string, unknown> | readonly unknown[] => typeof value === "object" && value !== null;
const own = (value: Record<string, unknown> | readonly unknown[], key: string): unknown => Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const keysOf = (value: Record<string, unknown> | readonly unknown[]): readonly string[] => Array.isArray(value) ? value.map((_, index) => String(index)) : Object.keys(value);

function join(path: string, key: string, array: boolean): string {
  return array ? `${path}[${key}]` : path === "" ? key : `${path}.${key}`;
}

function walk(path: string, before: unknown, after: unknown, out: FieldChange[]): void {
  if (isContainer(before) && isContainer(after) && Array.isArray(before) === Array.isArray(after)) {
    const keys = [...new Set([...keysOf(before), ...keysOf(after)])];
    if (keys.length === 0) { out.push({ path, kind: "Unchanged", before, after }); return; }
    const array = Array.isArray(before);
    for (const key of keys) {
      const had = Object.hasOwn(before, key), has = Object.hasOwn(after, key);
      const next = join(path, key, array);
      if (had && has) walk(next, own(before, key), own(after, key), out);
      else out.push({ path: next, kind: had ? "Removed" : "Added", before: had ? own(before, key) : undefined, after: has ? own(after, key) : undefined });
    }
    return;
  }
  const same = before === after;
  out.push({ path, kind: same ? "Unchanged" : "Changed", before, after });
}

/** Every field of either value with whether the second added, removed, changed or kept it, in first-seen order. */
export function diffFields(before: unknown, after: unknown): readonly FieldChange[] {
  const out: FieldChange[] = [];
  walk("", before, after, out);
  return out;
}
