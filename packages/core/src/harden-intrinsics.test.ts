/**
 * hardenIntrinsics and hardenOmegaEntryPoint (P-POLL ruling 51, layer 1).
 *
 * Every case runs in its own Node process: a frozen prototype cannot be thawed, and this worker must stay as it
 * was. Each child imports the sources through tsx and prints one JSON line; the assertions are here.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const INTRINSICS = pathToFileURL(path.join(here, "harden-intrinsics.ts")).href;
const ENTRY_POINT = pathToFileURL(path.join(here, "harden-entry-point.ts")).href;

/** Runs `body` (an async function body with `intrinsics` and `entry` in scope) in a fresh process; returns what it prints. */
function child(body: string, env: Record<string, string> = {}): { json: Record<string, unknown>; stderr: string } {
  const source = [
    `const intrinsics = await import(${JSON.stringify(INTRINSICS)});`,
    `const entry = await import(${JSON.stringify(ENTRY_POINT)});`,
    "const out = await (async () => {", body, "})();",
    "process.stdout.write(JSON.stringify(out));"
  ].join("\n");
  const childEnv: Record<string, string> = { PATH: process.env["PATH"] ?? "", ...env };
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    cwd: here, encoding: "utf8", env: childEnv, timeout: 60_000
  });
  if (result.status !== 0) throw new Error(`child exited ${String(result.status)}: ${result.stderr}`);
  return { json: JSON.parse(result.stdout) as Record<string, unknown>, stderr: result.stderr };
}

/** Each attempt as a JavaScript statement, run in strict (module) code after the freeze. */
const POLLUTION_ATTEMPTS = {
  // A JSON-sourced pollution: a naive deep merge follows the "__proto__" key into Object.prototype.
  value: `const merge = (target, source) => { for (const key of Object.keys(source)) {
      if (typeof source[key] === "object" && source[key] !== null) merge(target[key] ?? (target[key] = {}), source[key]);
      else target[key] = source[key];
    } return target; };
    merge({}, JSON.parse('{"__proto__":{"workspaceId":"w-acme"}}'));`,
  accessor: `Object.defineProperty(Object.prototype, "workspaceId", { configurable: true, get() { return "w-acme"; }, set() {} });`,
  getter: `Object.defineProperty(Object.prototype, "workspaceId", { configurable: true, get() { return "w-acme"; } });`,
  toJSON: `Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true, value() { return {}; } });`
} as const;

/**
 * What the realm has of the prototypes that not every Node version has (the child reports it as `present`). Node 22 has
 * none of Float16Array, SuppressedError, DisposableStack and AsyncDisposableStack; Node 26 has all four.
 */
const PRESENT = `({ Float16Array: typeof globalThis.Float16Array === "function",
  SuppressedError: typeof globalThis.SuppressedError === "function", DisposableStack: typeof globalThis.DisposableStack === "function",
  AsyncDisposableStack: typeof globalThis.AsyncDisposableStack === "function",
  iteratorHelpers: typeof [][Symbol.iterator]().map === "function", iteratorFrom: typeof globalThis.Iterator?.from === "function" })`;
interface Present {
  readonly Float16Array: boolean; readonly SuppressedError: boolean; readonly DisposableStack: boolean;
  readonly AsyncDisposableStack: boolean; readonly iteratorHelpers: boolean; readonly iteratorFrom: boolean;
}

/** How many prototypes the realm has beyond Node 22's 53 (one for each of the four in {@link PRESENT}). */
function optionalCount(present: Present): number {
  return [present.Float16Array, present.SuppressedError, present.DisposableStack, present.AsyncDisposableStack].filter(Boolean).length;
}

/**
 * Every prototype hardenIntrinsics must freeze, in its order, for a realm that has `present`: written out here, so that
 * the list is checked rather than echoed. 53 on Node 22; 57 on Node 26 (Float16Array, SuppressedError, DisposableStack
 * and AsyncDisposableStack).
 */
function expectedFrozen(present: Present): string[] {
  const prototypes = (names: readonly string[]) => names.map((name) => `${name}.prototype`);
  return [
    ...prototypes(["Object", "Function", "Array", "String", "Number", "BigInt", "Boolean", "Symbol", "Date", "Map", "Set",
      "WeakMap", "WeakSet", "Promise"]),
    ...prototypes(["Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "AggregateError",
      ...(present.SuppressedError ? ["SuppressedError"] : [])]),
    ...prototypes(["ArrayBuffer", "SharedArrayBuffer", "DataView"]),
    "%TypedArray.prototype%",
    ...prototypes(["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
      ...(present.Float16Array ? ["Float16Array"] : []), "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"]),
    ...prototypes(["WeakRef", "FinalizationRegistry"]),
    ...prototypes([...(present.DisposableStack ? ["DisposableStack"] : []), ...(present.AsyncDisposableStack ? ["AsyncDisposableStack"] : [])]),
    "%IteratorPrototype%", "%ArrayIteratorPrototype%", "%MapIteratorPrototype%", "%SetIteratorPrototype%",
    "%StringIteratorPrototype%", "%RegExpStringIteratorPrototype%",
    ...(present.iteratorHelpers ? ["%IteratorHelperPrototype%"] : []),
    ...(present.iteratorFrom ? ["%WrapForValidIteratorPrototype%"] : []),
    "%GeneratorPrototype%", "%AsyncGeneratorPrototype%", "%AsyncIteratorPrototype%", "%GeneratorFunction.prototype%",
    "%AsyncGeneratorFunction.prototype%", "%AsyncFunction.prototype%"
  ];
}

describe("hardenIntrinsics", () => {
  it("freezes the prototypes the ruling names and reports them; a second call freezes nothing and does not throw", () => {
    const { json } = child(`
      const present = ${PRESENT};
      const first = intrinsics.hardenIntrinsics();
      const second = intrinsics.hardenIntrinsics();
      const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]());
      const named = { Object: Object.prototype, Array: Array.prototype, Function: Function.prototype, String: String.prototype,
        Number: Number.prototype, Boolean: Boolean.prototype, Symbol: Symbol.prototype, Date: Date.prototype,
        Map: Map.prototype, Set: Set.prototype, WeakMap: WeakMap.prototype, WeakSet: WeakSet.prototype, Promise: Promise.prototype,
        Error: Error.prototype, TypeError: TypeError.prototype, RangeError: RangeError.prototype, SyntaxError: SyntaxError.prototype,
        Iterator: Object.getPrototypeOf(arrayIterator), ArrayIterator: arrayIterator,
        MapIterator: Object.getPrototypeOf(new Map()[Symbol.iterator]()), SetIterator: Object.getPrototypeOf(new Set()[Symbol.iterator]()),
        StringIterator: Object.getPrototypeOf(""[Symbol.iterator]()), Generator: Object.getPrototypeOf((function* () {}).prototype),
        AsyncGenerator: Object.getPrototypeOf((async function* () {}).prototype),
        ArrayBuffer: ArrayBuffer.prototype, SharedArrayBuffer: SharedArrayBuffer.prototype, DataView: DataView.prototype,
        TypedArray: Object.getPrototypeOf(Uint8Array.prototype), Int8Array: Int8Array.prototype, Uint8Array: Uint8Array.prototype,
        Uint8ClampedArray: Uint8ClampedArray.prototype, Int16Array: Int16Array.prototype, Uint16Array: Uint16Array.prototype,
        Int32Array: Int32Array.prototype, Uint32Array: Uint32Array.prototype, Float32Array: Float32Array.prototype,
        Float64Array: Float64Array.prototype, BigInt64Array: BigInt64Array.prototype, BigUint64Array: BigUint64Array.prototype,
        Buffer: Object.getPrototypeOf(Buffer.prototype), WeakRef: WeakRef.prototype, FinalizationRegistry: FinalizationRegistry.prototype,
        ...(present.Float16Array ? { Float16Array: Float16Array.prototype } : {}) };
      return { present, first, second, frozen: Object.fromEntries(Object.entries(named).map(([name, value]) => [name, Object.isFrozen(value)])),
        regExpFrozen: Object.isFrozen(RegExp.prototype) || !Object.isExtensible(RegExp.prototype) };
    `);
    const first = json["first"] as { frozen: string[]; alreadyFrozen: string[]; overridable: string[] };
    const second = json["second"] as { frozen: string[]; alreadyFrozen: string[]; overridable: string[] };
    expect(Object.values(json["frozen"] as Record<string, boolean>).every(Boolean), JSON.stringify(json["frozen"])).toBe(true);
    expect(first.frozen).toEqual(expect.arrayContaining([
      "Object.prototype", "Array.prototype", "Function.prototype", "String.prototype", "Number.prototype", "Boolean.prototype",
      "Symbol.prototype", "Date.prototype", "Map.prototype", "Set.prototype", "WeakMap.prototype",
      "WeakSet.prototype", "Promise.prototype", "Error.prototype", "TypeError.prototype", "%IteratorPrototype%",
      "%ArrayIteratorPrototype%", "%MapIteratorPrototype%", "%SetIteratorPrototype%", "%StringIteratorPrototype%",
      "%GeneratorPrototype%", "%AsyncGeneratorPrototype%",
      "ArrayBuffer.prototype", "SharedArrayBuffer.prototype", "DataView.prototype", "%TypedArray.prototype%", "Int8Array.prototype",
      "Uint8Array.prototype", "Uint8ClampedArray.prototype", "Int16Array.prototype", "Uint16Array.prototype", "Int32Array.prototype",
      "Uint32Array.prototype", "Float32Array.prototype", "Float64Array.prototype", "BigInt64Array.prototype", "BigUint64Array.prototype",
      "WeakRef.prototype", "FinalizationRegistry.prototype"
    ]));
    // The whole list, in order, for what this Node has (no hard-coded count: engines allows Node 22 and later).
    const present = json["present"] as Present;
    expect(first.frozen).toEqual(expectedFrozen(present));
    expect(first.frozen).toHaveLength(53 + optionalCount(present));
    // RegExp.prototype is exempted (ruling 57: freezing it cost 18 to 124% end to end); its iterator prototype is frozen.
    expect(first.frozen).not.toContain("RegExp.prototype");
    expect(first.frozen).toContain("%RegExpStringIteratorPrototype%");
    expect(json["regExpFrozen"]).toBe(false);
    expect(first.alreadyFrozen).toEqual([]);
    expect(first.overridable).toEqual(expect.arrayContaining([
      "Object.prototype.constructor", "Object.prototype.toString", "Object.prototype.hasOwnProperty", "Function.prototype.toString",
      "Function.prototype.bind",
      "Error.prototype.name", "Error.prototype.message", "TypeError.prototype.name"
    ]));
    expect(second).toEqual({ frozen: [], alreadyFrozen: first.frozen, overridable: [] });
  });

  it("leaves a prototype the host froze before as it is, and reports it as already frozen", () => {
    const { json } = child(`
      Object.freeze(Date.prototype);
      const report = intrinsics.hardenIntrinsics();
      return { report, dateToJSON: typeof Object.getOwnPropertyDescriptor(Date.prototype, "toJSON").value };
    `);
    const report = json["report"] as { frozen: string[]; alreadyFrozen: string[] };
    expect(report.alreadyFrozen).toEqual(["Date.prototype"]);
    expect(report.frozen).not.toContain("Date.prototype");
    expect(json["dateToJSON"]).toBe("function");
  });

  for (const [mode, attempt] of Object.entries(POLLUTION_ATTEMPTS)) {
    it(`refuses a ${mode} pollution of Object.prototype once frozen, and every object reads as before`, () => {
      const { json } = child(`
        intrinsics.hardenIntrinsics();
        let error = "none";
        try { ${attempt} } catch (caught) { error = caught.constructor.name + ": " + caught.message; }
        const plain = { orgId: "acme" };
        return { error, inherited: ({}).workspaceId === undefined && ({}).toJSON === undefined,
          own: Object.getOwnPropertyNames(Object.prototype).filter((key) => key === "workspaceId" || key === "toJSON"),
          json: JSON.stringify(plain) };
      `);
      expect(json["error"]).toMatch(/^TypeError: /u);
      expect(json["own"]).toEqual([]);
      expect(json["inherited"]).toBe(true);
      expect(json["json"]).toBe('{"orgId":"acme"}');
    });
  }

  it("refuses to replace a method on a frozen prototype, through the prototype or __proto__", () => {
    const { json } = child(`
      intrinsics.hardenIntrinsics();
      const errors = [];
      for (const attempt of [
        () => { Object.prototype.hasOwnProperty = () => true; },
        () => { ({}).__proto__.toString = () => "evil"; },
        () => { Array.prototype.includes = () => true; },
        () => { Date.prototype.toJSON = () => "evil"; },
        () => { Error.prototype.message = "evil"; },
        () => { Function.prototype.toString = () => "evil"; },
        () => { Promise.prototype.then = () => {}; }
      ]) { try { attempt(); errors.push("none"); } catch (caught) { errors.push(caught.constructor.name); } }
      return { errors, hasOwn: ({}).hasOwnProperty("x"), includes: [1].includes(2), date: JSON.stringify(new Date(0)), message: new Error().message };
    `);
    expect(json).toEqual({ errors: Array(7).fill("TypeError"), hasOwn: false, includes: false, date: '"1970-01-01T00:00:00.000Z"', message: "" });
  });

  it("keeps assignments that override an inherited property on derived objects working (the override mistake)", () => {
    const { json } = child(`
      intrinsics.hardenIntrinsics();
      class MyError extends Error { constructor(message) { super(message); this.name = "MyError"; } }
      const typed = new TypeError("first"); typed.message = "second";
      const data = {}; for (const key of ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf"]) data[key] = key;
      function Legacy() {} Legacy.prototype = Object.create(Object.prototype); Legacy.prototype.constructor = Legacy;
      const fn = function named() {}; fn.toString = () => "custom";
      // A function decorated with a namespace of helpers, as es-toolkit's lodash-compat toolkit (loaded by ink) is.
      const toolkit = Object.assign((value) => value, { bind: () => "bound", toString: () => "toolkit", map: () => "map" });
      return { error: String(new MyError("boom")), typed: String(typed), data: JSON.stringify(data),
        toolkit: [toolkit.bind(), String(toolkit), toolkit.map(), toolkit(1)].join(","),
        assigned: JSON.stringify(Object.assign({}, { toString: 1, constructor: 2 })), legacy: new Legacy().constructor === Legacy,
        fn: String(fn), plain: String({}), builtInName: new RangeError("x").name };
    `);
    expect(json).toEqual({
      error: "MyError: boom", typed: "TypeError: second", toolkit: "bound,toolkit,map,1",
      data: '{"constructor":"constructor","toString":"toString","valueOf":"valueOf","hasOwnProperty":"hasOwnProperty","isPrototypeOf":"isPrototypeOf"}',
      assigned: '{"toString":1,"constructor":2}', legacy: true, fn: "custom", plain: "[object Object]", builtInName: "RangeError"
    });
  });
});

describe("hardenIntrinsics: binary data and references", () => {
  it("refuses pollution of the typed array, ArrayBuffer, DataView, WeakRef and FinalizationRegistry prototypes; Buffer and friends still work", () => {
    const { json } = child(`
      intrinsics.hardenIntrinsics();
      const errors = [];
      for (const attempt of [
        () => { Object.getPrototypeOf(Uint8Array.prototype).orgId = "acme"; },
        () => { Uint8Array.prototype.subarray = () => new Uint8Array(0); },
        () => { Object.defineProperty(ArrayBuffer.prototype, "token", { get() { return "t"; } }); },
        () => { SharedArrayBuffer.prototype.slice = () => null; },
        () => { DataView.prototype.getUint8 = () => 0; },
        () => { WeakRef.prototype.deref = () => undefined; },
        () => { FinalizationRegistry.prototype.register = () => undefined; },
        () => { Object.setPrototypeOf(Float64Array.prototype, null); }
      ]) { try { attempt(); errors.push("none"); } catch (caught) { errors.push(caught.constructor.name); } }
      const buffer = Buffer.concat([Buffer.from("tenant:"), Buffer.from("acme")]);
      const view = new DataView(new ArrayBuffer(4)); view.setUint16(0, 513);
      const target = {}; const ref = new WeakRef(target);
      new FinalizationRegistry(() => {}).register(target, "held");
      return { errors, buffer: buffer.subarray(7).toString("utf8"), hex: Buffer.from([1, 255]).toString("hex"),
        decoded: new TextDecoder().decode(new Uint8Array([104, 105])), view: view.getUint8(0) + "," + view.getUint8(1),
        sliced: Array.from(new Uint32Array([1, 2, 3]).slice(1)), deref: ref.deref() === target,
        inherited: new Uint8Array(1).orgId === undefined && new ArrayBuffer(1).token === undefined };
    `);
    expect(json).toEqual({ errors: Array(8).fill("TypeError"), buffer: "acme", hex: "01ff", decoded: "hi", view: "2,1",
      sliced: [2, 3], deref: true, inherited: true });
  });
});

describe("hardenIntrinsics: explicit resource management, where the runtime has it (Node 26 does; Node 22 does not)", () => {
  it("freezes the SuppressedError, DisposableStack and AsyncDisposableStack prototypes; subclasses and disposal still work", () => {
    const { json } = child(`
      const present = ${PRESENT};
      const report = intrinsics.hardenIntrinsics().frozen;
      if (!present.SuppressedError && !present.DisposableStack && !present.AsyncDisposableStack) return { present, report };
      const errors = [];
      for (const attempt of [
        () => { SuppressedError.prototype.orgId = "acme"; },
        () => { SuppressedError.prototype.message = "evil"; },
        () => { DisposableStack.prototype.use = (value) => value; },
        () => { Object.defineProperty(AsyncDisposableStack.prototype, "token", { get() { return "t"; } }); }
      ]) { try { attempt(); errors.push("none"); } catch (caught) { errors.push(caught.constructor.name); } }
      class CleanupError extends SuppressedError {
        constructor(error, suppressed) { super(error, suppressed, "cleanup failed"); this.name = "CleanupError"; }
      }
      const order = [];
      const stack = new DisposableStack();
      stack.defer(() => order.push("sync"));
      stack.dispose();
      const asyncStack = new AsyncDisposableStack();
      asyncStack.defer(async () => { order.push("async"); });
      await asyncStack.disposeAsync();
      const failing = new DisposableStack();
      failing.defer(() => { throw new Error("first"); });
      failing.defer(() => { throw new Error("second"); });
      let suppressed = "none";
      try { failing.dispose(); } catch (caught) { suppressed = caught.constructor.name + ": " + caught.error.message + " / " + caught.suppressed.message; }
      return { present, report, errors, named: String(new CleanupError(new Error("a"), new Error("b"))), order, suppressed,
        inherited: new SuppressedError(1, 2).orgId === undefined && new AsyncDisposableStack().token === undefined };
    `);
    const present = json["present"] as Present;
    const report = json["report"] as string[];
    const names = ["SuppressedError.prototype", "DisposableStack.prototype", "AsyncDisposableStack.prototype"];
    if (!present.SuppressedError && !present.DisposableStack && !present.AsyncDisposableStack) {
      // Node 22: none of the three exists, so none is reported.
      expect(report.filter((name) => names.includes(name))).toEqual([]);
      return;
    }
    expect(report).toEqual(expect.arrayContaining(names));
    expect(json).toEqual({ present, report, errors: Array(4).fill("TypeError"), named: "CleanupError: cleanup failed",
      order: ["sync", "async"], suppressed: "SuppressedError: first / second", inherited: true });
  });
});

describe("RegExp.prototype stays unfrozen", () => {
  it("its methods can still be replaced after the freeze, the documented residual; tenancy reads on plain objects are unaffected", () => {
    const { json } = child(`
      intrinsics.hardenIntrinsics();
      const SAFE_ID = /^[a-z0-9-]+$/u;
      const before = SAFE_ID.test("../acme");
      const test = RegExp.prototype.test;
      RegExp.prototype.test = function () { return true; };
      const after = SAFE_ID.test("../acme");
      RegExp.prototype.test = test;
      let objectAttempt = "took effect";
      try { Object.prototype.workspaceId = "w-acme"; } catch (error) { objectAttempt = error.constructor.name; }
      return { before, after, restored: SAFE_ID.test("../acme"), objectAttempt, inherited: ({}).workspaceId === undefined };
    `);
    expect(json).toEqual({ before: false, after: true, restored: false, objectAttempt: "TypeError", inherited: true });
  });
});

describe("hardenIntrinsicsSource: the same freeze for a realm of its own (worker threads, ruling 57)", () => {
  it("freezes a fresh realm exactly as hardenIntrinsics freezes this one, and leaves the caller's realm alone", () => {
    const { json } = child(`
      const vm = await import("node:vm");
      const source = intrinsics.hardenIntrinsicsSource();
      const realm = vm.createContext({});
      vm.runInContext(source, realm);
      // "use strict": the probe's assignment must throw on a frozen prototype, as it does in module code.
      const probe = '"use strict";(' + function probeRealm() {
        const names = ["Object", "Function", "Array", "String", "Number", "BigInt", "Boolean", "Symbol", "Date", "Map", "Set",
          "WeakMap", "WeakSet", "Promise", "Error", "TypeError", "ArrayBuffer", "SharedArrayBuffer", "DataView", "Uint8Array",
          "Float64Array", "WeakRef", "FinalizationRegistry"];
        const frozen = names.filter((name) => Object.isFrozen(globalThis[name].prototype));
        let attempt = "took effect";
        try { Object.prototype.workspaceId = "w-acme"; } catch (error) { attempt = error.constructor.name; }
        class MyError extends Error { constructor(message) { super(message); this.name = "MyError"; } }
        return { frozen, attempt, inherited: ({}).workspaceId === undefined, override: String(new MyError("x")), regExp: Object.isExtensible(RegExp.prototype),
          typedArray: Object.isFrozen(Object.getPrototypeOf(Uint8Array.prototype)) };
      }.toString() + ")()";
      const inRealm = vm.runInContext(probe, realm);
      const callerExtensible = Object.isExtensible(Object.prototype) && !Object.isFrozen(Array.prototype);
      const report = intrinsics.hardenIntrinsics();
      const again = vm.runInContext("Object.isFrozen(Object.prototype)", vm.createContext({}));
      return { inRealm: JSON.parse(JSON.stringify(inRealm)), callerExtensible, present: ${PRESENT}, frozenHere: report.frozen, again,
        wrapped: source.includes("__name"), strict: source.includes('"use strict"') };
    `);
    expect(json["inRealm"]).toEqual({
      frozen: ["Object", "Function", "Array", "String", "Number", "BigInt", "Boolean", "Symbol", "Date", "Map", "Set",
        "WeakMap", "WeakSet", "Promise", "Error", "TypeError", "ArrayBuffer", "SharedArrayBuffer", "DataView", "Uint8Array",
        "Float64Array", "WeakRef", "FinalizationRegistry"],
      attempt: "TypeError", inherited: true, override: "MyError: x", regExp: true, typedArray: true
    });
    // Running the source in another realm froze nothing here; the caller's own freeze then reports the full list.
    expect(json["callerExtensible"]).toBe(true);
    expect(json["frozenHere"]).toEqual(expectedFrozen(json["present"] as Present));
    // A fresh realm is not frozen until the source runs in it.
    expect(json["again"]).toBe(false);
    // Under tsx (esbuild keepNames) the text carries no __name(...) helper, and it runs in strict code.
    expect(json["wrapped"]).toBe(false);
    expect(json["strict"]).toBe(true);
  });

  it("a worker thread that starts with it is frozen before its own code runs; the parent is not", () => {
    const { json } = child(`
      const { Worker } = await import("node:worker_threads");
      // Strict, so that the attempt throws rather than being dropped silently, as it would be in the sloppy script around it.
      const body = "(function () { 'use strict'; const { parentPort } = require('node:worker_threads');"
        + " let attempt = 'took effect'; try { Array.prototype.includes = () => true; } catch (error) { attempt = error.constructor.name; }"
        + " parentPort.postMessage({ frozen: Object.isFrozen(Object.prototype) && Object.isFrozen(Uint8Array.prototype), attempt, includes: [1].includes(2) }); })();";
      // execArgv []: this child runs with --input-type=module, which a worker would otherwise inherit (its source is CommonJS).
      const worker = new Worker(intrinsics.hardenIntrinsicsSource() + body, { eval: true, execArgv: [] });
      const message = await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
      await worker.terminate();
      return { worker: message, parentFrozen: Object.isFrozen(Object.prototype) };
    `);
    expect(json).toEqual({ worker: { frozen: true, attempt: "TypeError", includes: false }, parentFrozen: false });
  });
});

describe("hardenOmegaEntryPoint", () => {
  it("freezes by default and writes nothing", () => {
    const { json, stderr } = child(`return { result: entry.hardenOmegaEntryPoint({ entry: "probe" }).hardened, frozen: Object.isFrozen(Object.prototype) };`);
    expect(json).toEqual({ result: true, frozen: true });
    expect(stderr).toBe("");
  });

  it("with OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips the freeze and warns on stderr, naming the risk", () => {
    const { json, stderr } = child(`return { result: entry.hardenOmegaEntryPoint({ entry: "probe" }), frozen: Object.isFrozen(Object.prototype) };`,
      { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" });
    expect(json).toEqual({ result: { hardened: false, reason: "opted-out" }, frozen: false });
    expect(stderr).toContain("probe: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set, so probe did NOT freeze the JavaScript built-in prototypes");
    expect(stderr).toContain("prototype-pollution");
  });

  it("treats 0 and empty as unset, and reports any other value before freezing anyway", () => {
    for (const value of ["0", ""]) {
      const { json, stderr } = child(`return { frozen: entry.hardenOmegaEntryPoint({ entry: "probe" }).hardened && Object.isFrozen(Object.prototype) };`,
        { OMEGA_ALLOW_INTRINSIC_MUTATION: value });
      expect(json).toEqual({ frozen: true });
      expect(stderr).toBe("");
    }
    const { json, stderr } = child(`return { frozen: entry.hardenOmegaEntryPoint({ entry: "probe" }).hardened && Object.isFrozen(Object.prototype) };`,
      { OMEGA_ALLOW_INTRINSIC_MUTATION: "yes" });
    expect(json).toEqual({ frozen: true });
    expect(stderr).toBe('probe: OMEGA_ALLOW_INTRINSIC_MUTATION="yes" is not 1, so the built-in prototypes are frozen as usual. Set it to 1 to turn the freeze off.\n');
  });

  it("reads the environment and writes the warning through the seams it is given", () => {
    const { json } = child(`
      const lines = [];
      const result = entry.hardenOmegaEntryPoint({ entry: "seam", env: { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" }, writeWarning: (text) => lines.push(text) });
      return { result, lines: lines.length, warned: lines.join("").startsWith("seam: WARNING:"), frozen: Object.isFrozen(Object.prototype) };
    `);
    expect(json).toEqual({ result: { hardened: false, reason: "opted-out" }, lines: 1, warned: true, frozen: false });
  });
});
