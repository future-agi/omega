/**
 * @module docs-mcp/harden-realm
 *
 * The docs MCP server (`server.mjs`) and its grep worker thread (`tools/_grep-worker.mjs`) freeze the JavaScript built-in
 * prototypes of their realm before they read input, as Omega's other processes do (P-POLL rulings 51 and 57 (3); the
 * security page's "Process hardening" lists what is frozen and why). A worker thread has a realm of its own, which the
 * server's freeze does not reach, so the grep worker freezes its own before it reads the caller's pattern.
 *
 * The server runs from a checkout with no build and imports no `@omega` package, so the freeze is a copy:
 * `freezeRealmIntrinsics` at the end of this file is the function `tsc` emits into packages/core/dist/harden-intrinsics.js
 * from packages/core/src/harden-intrinsics.ts, character for character. harden-realm.test.mjs fails when the two differ:
 * then copy the function again from a fresh `pnpm --filter @omega/core build`.
 */

/** As in `@omega/core`: `1` turns the server's freeze off, and every start then prints a warning. */
export const OMEGA_ALLOW_INTRINSIC_MUTATION_ENV = "OMEGA_ALLOW_INTRINSIC_MUTATION";

// Taken when this module loads, before the server or the worker reads anything, so that code which runs later cannot
// hand the freeze a replaced Object.freeze. Each realm that imports this module takes its own.
const PRIMORDIALS = Object.freeze({
  freeze: Object.freeze,
  isFrozen: Object.isFrozen,
  getPrototypeOf: Object.getPrototypeOf,
  hasOwn: Object.hasOwn,
  ownKeys: Reflect.ownKeys,
  defineProperty: Reflect.defineProperty,
  getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor
});

/**
 * Freezes the built-in prototypes of the realm this module was loaded in, as `hardenIntrinsics()` of `@omega/core` does,
 * and returns `{ frozen, alreadyFrozen, overridable }`. It ignores the opt-out: the grep worker that calls it loads no
 * code but its own. Idempotent.
 */
export function hardenRealm() {
  return freezeRealmIntrinsics(PRIMORDIALS);
}

/** The warning an opted-out server prints at every start (the text of `@omega/core`'s intrinsicMutationOptOutWarning). */
export function intrinsicMutationOptOutWarning(entry) {
  return [
    `${entry}: WARNING: ${OMEGA_ALLOW_INTRINSIC_MUTATION_ENV}=1 is set, so ${entry} did NOT freeze the JavaScript built-in prototypes`
      + " (Object.prototype, Array.prototype, Function.prototype and the others).",
    `${entry}: Any code in this process can now add or replace inherited properties on them. A prototype-pollution bug, such as a merge`
      + " of untrusted JSON that follows a \"__proto__\" key, can then give every object an inherited orgId, workspaceId, token or toJSON"
      + " and carry one tenant's data or authority to another.",
    `${entry}: Unset ${OMEGA_ALLOW_INTRINSIC_MUTATION_ENV} unless a dependency that changes a built-in prototype after start-up needs it.`,
    ""
  ].join("\n");
}

/**
 * The server's start-up step, with the rules of `@omega/core`'s hardenOmegaEntryPoint: freeze, unless
 * `OMEGA_ALLOW_INTRINSIC_MUTATION=1`, which skips it and writes the warning; another value than `1`, `0` or empty is
 * reported, and the freeze happens. Returns `{ hardened: true, report }` or `{ hardened: false, reason: "opted-out" }`.
 */
export function hardenDocsMcpProcess({ entry = "omega-docs", env = process.env, writeWarning = (text) => process.stderr.write(text) } = {}) {
  const raw = env[OMEGA_ALLOW_INTRINSIC_MUTATION_ENV];
  const value = (raw ?? "").trim();
  if (value === "1") {
    writeWarning(intrinsicMutationOptOutWarning(entry));
    return { hardened: false, reason: "opted-out" };
  }
  if (value !== "" && value !== "0") {
    writeWarning(`${entry}: ${OMEGA_ALLOW_INTRINSIC_MUTATION_ENV}=${JSON.stringify(raw)} is not 1, so the built-in prototypes are frozen`
      + " as usual. Set it to 1 to turn the freeze off.\n");
  }
  return { hardened: true, report: hardenRealm() };
}

// ---------------------------------------------------------------------------------------------------------------------
// VENDORED: packages/core/dist/harden-intrinsics.js `freezeRealmIntrinsics`, verbatim (tsc output). Do not edit it here;
// change packages/core/src/harden-intrinsics.ts, build @omega/core, and copy the function again (harden-realm.test.mjs).
// ---------------------------------------------------------------------------------------------------------------------
export function freezeRealmIntrinsics(primordials) {
    const { freeze, isFrozen, getPrototypeOf, hasOwn, ownKeys, defineProperty, getOwnPropertyDescriptor } = primordials;
    const realm = globalThis;
    const ERROR_OVERRIDES = ["constructor", "name", "message", "toString"];
    // `bind`: a library that decorates a function with a namespace of helpers (es-toolkit's lodash-compat `toolkit`,
    // which ink loads, does `Object.assign(toolkit, { bind, toString, ... })`) assigns it on a function object.
    const FUNCTION_OVERRIDES = ["constructor", "toString", "bind"];
    // RegExp.prototype is left out on purpose (ruling 57; see the module comment for the cost and what that leaves open).
    const FUNDAMENTALS = ["Object", "Function", "Array", "String", "Number", "BigInt", "Boolean", "Symbol", "Date",
        "Map", "Set", "WeakMap", "WeakSet", "Promise"];
    // SuppressedError, DisposableStack and AsyncDisposableStack (explicit resource management) are newer than Node 22, which
    // lacks them; Node 26 has them. addGlobal skips a constructor the runtime does not have.
    const ERRORS = ["Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "AggregateError",
        "SuppressedError"];
    const BINARY = ["ArrayBuffer", "SharedArrayBuffer", "DataView"];
    const TYPED_ARRAYS = ["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
        "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"];
    const REFERENCES = ["WeakRef", "FinalizationRegistry"];
    const DISPOSABLE_STACKS = ["DisposableStack", "AsyncDisposableStack"];
    // Generator, async-generator and async functions, written as methods so that no transpiler renames or wraps them.
    const samples = { *generator() { }, async *asyncGenerator() { },
        async asyncFunction() { } };
    const list = [];
    const helpers = {
        isObjectLike(value) {
            return (typeof value === "object" && value !== null) || typeof value === "function";
        },
        add(name, value) {
            if (helpers.isObjectLike(value) && !list.some((entry) => entry.value === value))
                list.push({ name, value });
        },
        /** `<name>.prototype` of the global constructor `name`, where this runtime has it. */
        addGlobal(name) {
            const constructor = realm[name];
            if (typeof constructor === "function")
                helpers.add(`${name}.prototype`, constructor.prototype);
        },
        prototypeOf(value) {
            return helpers.isObjectLike(value) ? getPrototypeOf(value) : undefined;
        },
        /** The properties to make overridable on one prototype, before it is frozen. */
        overridableKeys(name, prototype) {
            if (prototype === Object.prototype)
                return ownKeys(prototype).filter((key) => typeof key === "string");
            if (prototype === Function.prototype)
                return FUNCTION_OVERRIDES;
            if (name.endsWith("Error.prototype"))
                return ERROR_OVERRIDES;
            return [];
        },
        /**
         * Turns `prototype[key]`, a writable configurable data property, into an accessor that keeps assignments on derived
         * objects working once `prototype` is frozen. Returns false when the property is not such a data property (absent,
         * already an accessor, read-only or non-configurable), which leaves it as it is.
         */
        makeOverridable(prototype, prototypeName, key) {
            const descriptor = getOwnPropertyDescriptor(prototype, key);
            if (descriptor === undefined || !hasOwn(descriptor, "value") || descriptor.writable !== true || descriptor.configurable !== true) {
                return false;
            }
            const original = descriptor.value;
            const accessor = {
                get() {
                    return original;
                },
                set(value) {
                    if (this === prototype)
                        throw new TypeError(`Cannot assign to read only property '${String(key)}' of ${prototypeName} (it is frozen)`);
                    if (!helpers.isObjectLike(this))
                        throw new TypeError(`Cannot create property '${String(key)}' on ${typeof this}`);
                    const own = getOwnPropertyDescriptor(this, key);
                    if (own !== undefined) {
                        // Only reached through Reflect.set with an explicit receiver: apply the ordinary [[Set]] rule for an own property.
                        if (!hasOwn(own, "value") || own.writable !== true || !defineProperty(this, key, { value })) {
                            throw new TypeError(`Cannot assign to read only property '${String(key)}' of object`);
                        }
                        return;
                    }
                    if (!defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true })) {
                        throw new TypeError(`Cannot add property ${String(key)}, object is not extensible`);
                    }
                }
            };
            freeze(accessor.get);
            freeze(accessor.set);
            if (!defineProperty(prototype, key, { get: accessor.get, set: accessor.set, enumerable: descriptor.enumerable === true, configurable: true })) {
                throw new TypeError(`hardenIntrinsics: could not make ${prototypeName}.${String(key)} overridable`);
            }
            return true;
        }
    };
    for (const name of [...FUNDAMENTALS, ...ERRORS, ...BINARY])
        helpers.addGlobal(name);
    helpers.add("%TypedArray.prototype%", getPrototypeOf(Uint8Array.prototype));
    for (const name of [...TYPED_ARRAYS, ...REFERENCES, ...DISPOSABLE_STACKS])
        helpers.addGlobal(name);
    const arrayIterator = getPrototypeOf([][Symbol.iterator]());
    helpers.add("%IteratorPrototype%", helpers.prototypeOf(arrayIterator));
    helpers.add("%ArrayIteratorPrototype%", arrayIterator);
    helpers.add("%MapIteratorPrototype%", getPrototypeOf(new Map()[Symbol.iterator]()));
    helpers.add("%SetIteratorPrototype%", getPrototypeOf(new Set()[Symbol.iterator]()));
    helpers.add("%StringIteratorPrototype%", getPrototypeOf(""[Symbol.iterator]()));
    helpers.add("%RegExpStringIteratorPrototype%", getPrototypeOf(/(?:)/gu[Symbol.matchAll]("")));
    // The iterator-helper prototypes, where the runtime has iterator helpers (Node 22 does).
    const values = [][Symbol.iterator]();
    if (typeof values.map === "function")
        helpers.add("%IteratorHelperPrototype%", getPrototypeOf(values.map((value) => value)));
    const IteratorConstructor = realm["Iterator"];
    if (typeof IteratorConstructor?.from === "function") {
        helpers.add("%WrapForValidIteratorPrototype%", getPrototypeOf(IteratorConstructor.from({ next() { return { done: true, value: undefined }; } })));
    }
    const asyncGeneratorPrototype = getPrototypeOf(samples.asyncGenerator.prototype);
    helpers.add("%GeneratorPrototype%", getPrototypeOf(samples.generator.prototype));
    helpers.add("%AsyncGeneratorPrototype%", asyncGeneratorPrototype);
    helpers.add("%AsyncIteratorPrototype%", helpers.prototypeOf(asyncGeneratorPrototype));
    helpers.add("%GeneratorFunction.prototype%", getPrototypeOf(samples.generator));
    helpers.add("%AsyncGeneratorFunction.prototype%", getPrototypeOf(samples.asyncGenerator));
    helpers.add("%AsyncFunction.prototype%", getPrototypeOf(samples.asyncFunction));
    const frozen = [];
    const alreadyFrozen = [];
    const overridable = [];
    const toFreeze = [];
    for (const entry of list) {
        if (isFrozen(entry.value))
            alreadyFrozen.push(entry.name);
        else
            toFreeze.push(entry);
    }
    // Every accessor is in place before the first freeze, so no prototype is ever frozen with an untamed property that
    // a derived object overrides.
    for (const entry of toFreeze) {
        for (const key of helpers.overridableKeys(entry.name, entry.value)) {
            if (helpers.makeOverridable(entry.value, entry.name, key))
                overridable.push(`${entry.name}.${String(key)}`);
        }
    }
    for (const entry of toFreeze) {
        freeze(entry.value);
        frozen.push(entry.name);
    }
    return { frozen, alreadyFrozen, overridable };
}
