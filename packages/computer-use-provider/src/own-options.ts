/**
 * Own-property reads of the computer-use desktop's options (PPOLL-DOCKER-DEFAULTS, lead rulings 381 and 434).
 *
 * `options.memory ?? "768m"` asks `Object.prototype` when the options hold no `memory`, so a prototype-pollution bug
 * elsewhere in the process (a JSON merge that wrote `__proto__.memory`) would size every desktop container, and an
 * inherited `image`, `dockerPath` or `runner` would choose what runs. {@link ownOption} reads a field by `ownField`'s
 * rule (packages/core/src/own-fields.ts, P-POLL B2 H4), the one meaning of "own" the container sandbox uses too: a field
 * the options hold themselves, or through their own class or base object (a class getter, an `Object.create` base),
 * counts; one only an `Object.prototype` holds is absent, so its documented default applies. `@omega/core` does not
 * export that helper and a package may not import another package's sources, so this private package keeps the rule
 * here.
 *
 * Where core's `ownField` lets a Proxy's `get` trap answer, a Proxy here is read through its property descriptors, as
 * packages/sandbox-hosted-provider/src/own-fields.ts reads one: a field a Proxy answers only through its `get` trap, with
 * no property behind it, is absent (as the `Object.hasOwn` reads before lead ruling 434 had it), and a `get` trap's answer
 * is never used, so it never sets a `docker run` argument. A transparent Proxy reads as its target.
 *
 * Internal: the package index does not export this module.
 */
import { types as utilTypes } from "node:util";

const capturedHasOwn = Object.hasOwn;
const capturedIsProxy = utilTypes.isProxy;
const capturedPrototypeOf = Object.getPrototypeOf;
const capturedOwnDescriptor = Object.getOwnPropertyDescriptor;
const capturedCall = Reflect.apply;
const realmObjectPrototype = Object.prototype;

/**
 * Whether `holder` is an `Object.prototype`: this realm's, or another realm's (a `vm` context's), which ends its chain
 * and holds the `Object.prototype` methods itself. A field found there exists only because something set it there.
 */
function isObjectPrototype(holder: object): boolean {
  return holder === realmObjectPrototype
    || (capturedPrototypeOf(holder) === null && capturedHasOwn(holder, "isPrototypeOf") && capturedHasOwn(holder, "propertyIsEnumerable")
      && capturedHasOwn(holder, "__lookupGetter__"));
}

/**
 * The property `key` as `value` holds it itself or through one of its own prototypes below `Object.prototype` (a
 * class's prototype, an `Object.create` base), read once by property access (`value[key]`, so a getter runs with `value`
 * as `this`); `undefined` when no such holder has it, whatever an `Object.prototype` holds (its getter never runs). On a
 * clean `Object.prototype` this is exactly `value[key]` for every ordinary object. When `value`, or a prototype the walk
 * passes, is a Proxy, the field is read from the holder's own property descriptor instead (its value, or its getter run
 * once with `value` as `this`), so no `get` trap's answer is ever returned.
 */
export function ownOption<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
export function ownOption(value: object, key: PropertyKey): unknown;
export function ownOption(value: object, key: PropertyKey): unknown {
  let proxied = false;
  for (let holder: object | null = value; holder !== null; holder = capturedPrototypeOf(holder) as object | null) {
    if (holder !== value && isObjectPrototype(holder)) return undefined;
    if (capturedIsProxy(holder)) proxied = true;
    if (!proxied) {
      if (capturedHasOwn(holder, key)) return (value as Record<PropertyKey, unknown>)[key];
      continue;
    }
    const descriptor = capturedOwnDescriptor(holder, key);
    if (descriptor === undefined) continue;
    if (capturedHasOwn(descriptor, "value")) return descriptor.value; // a data property (the descriptor's own fields only)
    return descriptor.get === undefined ? undefined : capturedCall(descriptor.get, value, []);
  }
  return undefined;
}

/**
 * `value`'s fields among `keys`, each read by {@link ownOption}, in an object with no prototype; a field `value` does not
 * hold (itself, or through its own class or base object), or holds as `undefined`, is left out.
 */
export function ownOptions<T extends object, K extends keyof T>(value: T, keys: readonly K[]): T {
  const copy = Object.create(null) as Record<PropertyKey, unknown>;
  for (const key of keys) {
    const field = ownOption(value, key);
    if (field !== undefined) copy[key as PropertyKey] = field;
  }
  return copy as T;
}
