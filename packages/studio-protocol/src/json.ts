import { StudioProtocolError } from "./errors.js";

/** Maximum permitted JSON nesting depth across Studio protocol parsers and redactors. */
export const STUDIO_MAX_JSON_DEPTH = 64;

/** JSON-safe values used by the local Studio protocol. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/**
 * Throws a 400 `invalid_request` when `value` nests plain objects/arrays deeper than `maxDepth`.
 * Iterative so arbitrarily deep payloads (e.g. 12,000 nested brackets) never overflow V8's call stack.
 */
export function assertJsonDepth(value: unknown, maxDepth = STUDIO_MAX_JSON_DEPTH): void {
  if (typeof value !== "object" || value === null) return;
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = [{ node: value, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > maxDepth) {
      throw new StudioProtocolError("invalid_request", `JSON nesting depth exceeds maximum of ${maxDepth}`, 400);
    }
    const node = current.node;
    if (Array.isArray(node)) {
      const nextDepth = current.depth + 1;
      for (let i = node.length - 1; i >= 0; i -= 1) {
        const item = node[i];
        if (typeof item === "object" && item !== null) {
          if (nextDepth > maxDepth) {
            throw new StudioProtocolError("invalid_request", `JSON nesting depth exceeds maximum of ${maxDepth}`, 400);
          }
          stack.push({ node: item, depth: nextDepth });
        }
      }
    } else if (typeof node === "object" && node !== null) {
      const nextDepth = current.depth + 1;
      for (const key of Object.keys(node)) {
        const desc = Object.getOwnPropertyDescriptor(node, key);
        if (desc === undefined || desc.get !== undefined || desc.set !== undefined) continue;
        const item = desc.value;
        if (typeof item === "object" && item !== null) {
          if (nextDepth > maxDepth) {
            throw new StudioProtocolError("invalid_request", `JSON nesting depth exceeds maximum of ${maxDepth}`, 400);
          }
          stack.push({ node: item, depth: nextDepth });
        }
      }
    }
  }
}

export function isJsonObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return isJsonValue(value);
}

export function isJsonValue(value: unknown): value is JsonValue {
  type Frame = { readonly node: unknown; readonly exit?: false } | { readonly node: object; readonly exit: true };
  const stack: Frame[] = [{ node: value }];
  const ancestors = new Set<object>();
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.exit === true) {
      ancestors.delete(frame.node);
      continue;
    }
    const current = frame.node;
    if (current === null || typeof current === "string" || typeof current === "boolean") continue;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== "object") return false;
    if (ancestors.has(current)) return false;
    if (Array.isArray(current)) {
      ancestors.add(current);
      stack.push({ node: current, exit: true });
      for (let i = current.length - 1; i >= 0; i -= 1) stack.push({ node: current[i] });
      continue;
    }
    const proto = Object.getPrototypeOf(current);
    if (proto !== Object.prototype && proto !== null) return false;
    ancestors.add(current);
    stack.push({ node: current, exit: true });
    for (const key of Object.keys(current)) stack.push({ node: (current as Record<string, unknown>)[key] });
  }
  return true;
}

export function assertJsonValue(value: unknown, path = "value"): asserts value is JsonValue {
  if (isJsonValue(value)) return;
  throw new Error(`${path} must be JSON-safe`);
}

export function asJsonObject(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !isJsonValue(value)) {
    throw new Error(`${path} must be a JSON object`);
  }
  return value as JsonObject;
}

export function cloneJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
