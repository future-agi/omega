// One stand-in for a tool for a harness step that replaces some of its fields (compact tool definitions; the write guard
// does not use it: it checks calls at the call site, write-guard.ts). The stand-in is a Proxy that keeps no field of the tool itself: apart from the replaced fields, every read,
// assignment, new key, `delete`, `in` check, key listing and prototype lookup goes to the ORIGINAL tool, so a field one of
// the tool's functions creates, changes or deletes is the field every other function of the tool sees.
//   - A function the tool holds itself (an own method) is returned as it is: core attests a tool by the source of its
//     `execute` and `projectResultForModel`, which a wrapper would change. Called as the stand-in's method it runs with
//     the stand-in as `this`, and every `this.field` it reads, assigns, creates or deletes reaches the tool. It cannot
//     read a `#private` field of the tool, nor is `this` the tool itself (for `this === tool` or a WeakMap key).
//   - A getter or setter the tool or its own class or base object holds runs with the tool as `this`, and a function a
//     getter returns is a stable wrapper that calls it with the tool as `this`.
//   - A method the tool's class or base object holds (not one `Object.prototype` holds) is a stable wrapper that calls it
//     with the tool as `this`, so it can read the tool's `#private` fields.
// The stand-in reports as its own (not enumerable) each getter, setter and method the tool's class or base object holds,
// running on the tool, so a reader that walks descriptors and applies a getter to the stand-in still runs it on the
// tool. A descriptor the stand-in reports is configurable (a Proxy cannot report one that is not). Each replaced field is the stand-in's own enumerable, writable, configurable data property: assigning or
// redefining it changes the stand-in only. `Object.preventExtensions` (and so `Object.freeze`) of the stand-in throws.
// Core's field reads (tool-annotation-reads.ts) treat a Proxy apart: when an `Object.prototype` holds a field the tool
// lacks, they read that field of the stand-in as undetermined (the restrictive value), where on the tool it is absent.

import type { ToolDefinition } from "@omega/core";

const capturedApply = Reflect.apply;
const capturedDefineProperty = Reflect.defineProperty;
const capturedDeleteProperty = Reflect.deleteProperty;
const capturedGet = Reflect.get;
const capturedHas = Reflect.has;
const capturedHasOwn = Object.hasOwn;
const capturedOwnDescriptor = Reflect.getOwnPropertyDescriptor;
const capturedOwnKeys = Reflect.ownKeys;
const capturedPrototypeOf = Reflect.getPrototypeOf;
const capturedSet = Reflect.set;
const capturedSetPrototypeOf = Reflect.setPrototypeOf;
const CapturedProxy = Proxy;
const realmObjectPrototype = Object.prototype;

/** Whether `holder` is an `Object.prototype`: this realm's, or a `vm` context's (no prototype, the Object.prototype methods its own). */
function isObjectPrototype(holder: object): boolean {
  return holder === realmObjectPrototype
    || (capturedPrototypeOf(holder) === null && capturedHasOwn(holder, "isPrototypeOf") && capturedHasOwn(holder, "propertyIsEnumerable")
      && capturedHasOwn(holder, "__lookupGetter__"));
}

/** The descriptor of `key` on the tool or its own class or base object (not an `Object.prototype`), and whether the tool itself holds it. */
function heldBy(tool: object, key: PropertyKey): { readonly descriptor: PropertyDescriptor; readonly own: boolean } | undefined {
  for (let holder: object | null = tool; holder !== null; holder = capturedPrototypeOf(holder)) {
    if (holder !== tool && isObjectPrototype(holder)) return undefined;
    const descriptor = capturedOwnDescriptor(holder, key);
    if (descriptor !== undefined) return { descriptor, own: holder === tool };
  }
  return undefined;
}

export function copyTool(tool: ToolDefinition, replace: Readonly<Partial<ToolDefinition>>): ToolDefinition {
  const values = replace as unknown as Readonly<Record<PropertyKey, unknown>>;
  const replaced = new Map<string | symbol, unknown>(capturedOwnKeys(values).map((key) => [key, values[key]]));
  const wrappers = new WeakMap<object, unknown>();
  // A function a getter returns, or a method of the tool's class: calls it with the tool as `this` (also through a stand-in of the stand-in).
  const onTool = (value: unknown): unknown => {
    if (typeof value !== "function") return value;
    const known = wrappers.get(value);
    if (known !== undefined) return known;
    const original = value as (...args: unknown[]) => unknown;
    const wrapper = function (...args: unknown[]): unknown {
      return capturedApply(original, tool, args);
    };
    wrappers.set(value, wrapper);
    return wrapper;
  };
  // The stand-in's own target stays empty and extensible, so the tool's fields can be reported without Proxy invariants.
  const target = {};
  const onReceiver = (receiver: unknown): unknown => (receiver === standIn ? tool : receiver);
  const standIn: object = new CapturedProxy(target, {
    get(_target, key, receiver) {
      if (replaced.has(key)) return replaced.get(key);
      const value = capturedGet(tool, key, onReceiver(receiver));
      const held = heldBy(tool, key);
      // An own data property (an own method included) is returned as it is; a class method or a getter's function runs on the tool.
      return held === undefined || (held.own && capturedHasOwn(held.descriptor, "value")) ? value : onTool(value);
    },
    set(_target, key, value, receiver) {
      if (replaced.has(key)) { replaced.set(key, value); return true; }
      return capturedSet(tool, key, value, onReceiver(receiver));
    },
    has(_target, key) { return replaced.has(key) || capturedHas(tool, key); },
    deleteProperty(_target, key) {
      if (replaced.has(key)) { replaced.delete(key); return true; }
      return capturedDeleteProperty(tool, key);
    },
    ownKeys() {
      const keys = capturedOwnKeys(tool);
      const listed = new Set<string | symbol>(keys);
      // The getters, setters and methods the tool's class or base object holds are listed too (see the descriptor below).
      for (let holder = capturedPrototypeOf(tool); holder !== null && !isObjectPrototype(holder); holder = capturedPrototypeOf(holder)) {
        for (const key of capturedOwnKeys(holder)) {
          if (listed.has(key) || key === "constructor") continue;
          listed.add(key);
          const held = capturedOwnDescriptor(holder, key)!;
          if (!capturedHasOwn(held, "value") || typeof held.value === "function") keys.push(key);
        }
      }
      for (const key of replaced.keys()) if (!listed.has(key)) keys.push(key);
      return keys;
    },
    getOwnPropertyDescriptor(_target, key) {
      if (replaced.has(key)) return { value: replaced.get(key), writable: true, enumerable: true, configurable: true };
      const held = heldBy(tool, key);
      if (held === undefined || (!held.own && key === "constructor")) return undefined;
      const { descriptor } = held;
      if (capturedHasOwn(descriptor, "value")) {
        if (held.own) return { ...descriptor, configurable: true };
        // A method of the tool's class or base object: reported as the stand-in's own, a wrapper that runs it on the tool,
        // so a reader that applies what it finds to the stand-in still runs it on the tool. Other data stays inherited.
        return typeof descriptor.value === "function"
          ? { value: onTool(descriptor.value), writable: descriptor.writable === true, enumerable: false, configurable: true }
          : undefined;
      }
      // A getter or setter, the tool's own or its class's: reported as the stand-in's own, running on the tool.
      const { get, set } = descriptor;
      return {
        enumerable: held.own && descriptor.enumerable === true, configurable: true,
        ...(get === undefined ? {} : { get: () => onTool(capturedApply(get, tool, [])) }),
        ...(set === undefined ? {} : { set: (value: unknown) => { capturedApply(set, tool, [value]); } })
      };
    },
    defineProperty(_target, key, descriptor) {
      if (replaced.has(key)) {
        if (!capturedHasOwn(descriptor, "value")) return false;
        replaced.set(key, descriptor.value);
        return true;
      }
      // Defining a field as not configurable through the stand-in throws a TypeError after the tool takes it: a Proxy cannot report it.
      return capturedDefineProperty(tool, key, descriptor);
    },
    getPrototypeOf() { return capturedPrototypeOf(tool); },
    setPrototypeOf(_target, prototype) { return capturedSetPrototypeOf(tool, prototype); },
    isExtensible() { return true; },
    preventExtensions() { return false; }
  });
  return standIn as ToolDefinition;
}
