// What changed between two states, as RFC 6902 operations: one concern, pure. Objects are compared key by
// key (a key only one side has is one `remove` or one `add` of its whole value), arrays index by index (the
// longer side's tail is added in order or removed from the end, so every operation applies in sequence), and
// anything else that differs is one `replace`. Paths are JSON Pointers (RFC 6901). Each change also keeps
// the value it had before, which a patch does not carry, so the page can show "was" next to "now".

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type JsonPatchOperation =
  | { readonly op: "add"; readonly path: string; readonly value: Json }
  | { readonly op: "remove"; readonly path: string }
  | { readonly op: "replace"; readonly path: string; readonly value: Json };

export type StateChange =
  | { readonly op: "add"; readonly path: string; readonly after: Json }
  | { readonly op: "remove"; readonly path: string; readonly before: Json }
  | { readonly op: "replace"; readonly path: string; readonly before: Json; readonly after: Json };

/** The changes that turn `before` into `after`, in an order that applies in sequence. */
export function diffJson(before: Json, after: Json): StateChange[] {
  const changes: StateChange[] = [];
  walk(before, after, "", changes);
  return changes;
}

/** The RFC 6902 patch document of `changes` (without the "before" values a patch does not carry). */
export function toJsonPatch(changes: readonly StateChange[]): JsonPatchOperation[] {
  return changes.map((change) => change.op === "remove"
    ? { op: "remove", path: change.path }
    : { op: change.op, path: change.path, value: change.after });
}

/** One reference token of a JSON Pointer: `~` is `~0` and `/` is `~1`. */
export function pointerToken(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** A JSON Pointer as people read it: `/nodes/route` is `nodes.route`, `/steps/1` is `steps[1]`. */
export function readablePath(pointer: string): string {
  if (pointer === "") return "(the whole state)";
  return pointer.slice(1).split("/").map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((text, key) => (/^\d+$/.test(key) ? `${text}[${key}]` : text === "" ? key : `${text}.${key}`), "");
}

export function jsonEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]!));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key]!, b[key]!));
}

function walk(before: Json, after: Json, path: string, out: StateChange[]): void {
  if (jsonEqual(before, after)) return;
  if (isObject(before) && isObject(after)) {
    for (const key of Object.keys(before)) {
      if (!Object.hasOwn(after, key)) out.push({ op: "remove", path: `${path}/${pointerToken(key)}`, before: before[key]! });
    }
    for (const key of Object.keys(after)) {
      const at = `${path}/${pointerToken(key)}`;
      if (Object.hasOwn(before, key)) walk(before[key]!, after[key]!, at, out);
      else out.push({ op: "add", path: at, after: after[key]! });
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const common = Math.min(before.length, after.length);
    for (let index = 0; index < common; index += 1) walk(before[index]!, after[index]!, `${path}/${index}`, out);
    for (let index = common; index < after.length; index += 1) out.push({ op: "add", path: `${path}/${index}`, after: after[index]! });
    for (let index = before.length - 1; index >= common; index -= 1) out.push({ op: "remove", path: `${path}/${index}`, before: before[index]! });
    return;
  }
  out.push({ op: "replace", path, before, after });
}

function isObject(value: Json): value is { readonly [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
