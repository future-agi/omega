/**
 * PPOLL-ANNOT verify repair: the read rule of tool-annotation-reads.ts. A field counts as the object holds it itself or
 * through its own class or base object, or as a Proxy answers it when no Object.prototype holds the key; it is absent
 * when only an Object.prototype holds it (this realm's or a vm context's). When an Object.prototype holds it and a Proxy
 * is on the object's chain before it, the Proxy's answer counts when it differs from that Object.prototype's data value,
 * and the read is UNDETERMINED when it is the same value or an accessor (which never runs; the trap is not called). An
 * object answer against an object that Object.prototype holds is UNDETERMINED too, since a trap may answer a copy or a
 * wrapper of it (PPOLL-ANNOT repair check RC-M1, lead ruling 186). On a clean prototype every shape reads as
 * `value[key]`. The process never calls hardenIntrinsics().
 */
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../scripts/lib/pollution-harness.mjs";
import { annotationRead, handedOn, heldMetadataField, isOrUndetermined, mediaWindowAnnotations, metadataField, resultMediaRequiredBy, syscallAnnotations, toolAnnotation, toolAnnotationsRead, toolMetadataField, UNDETERMINED } from "./tool-annotation-reads.js";
import type { JsonObject, ToolDefinition } from "./types.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
/** A get-trap Proxy over an empty target: it answers `fields` through its trap only and holds no property itself. */
function trapHeld<T>(fields: Record<string, unknown>): T {
  return new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : undefined) }) as T;
}
const tool = (annotations: unknown): ToolDefinition => ({ name: "t", description: "t", inputSchema: { type: "object" }, annotations, execute: () => null }) as ToolDefinition;
/** A get trap that answers every key from its target and a copy of every object or array it reads, inherited ones included (as Vue's reactive() wraps them). */
function copying<T extends object>(target: T, extra: ProxyHandler<T> = {}): T {
  return new Proxy(target, {
    ...extra,
    get: (held, key, receiver) => {
      const value: unknown = Reflect.get(held, key, receiver);
      return Array.isArray(value) ? [...value] : value !== null && typeof value === "object" ? { ...value } : value;
    }
  });
}
const DATA_MODES = MODES.slice(0, 2);

describe("tool-annotation-reads.ts", () => {
  it("the read rule: own, class, base, vm and Proxy holdings, on a clean prototype and under pollution", async () => {
    class Held {
      get readOnly(): boolean {
        return true;
      }
    }
    const context = vm.createContext({});
    const shapes: Record<string, object> = {
      own: { readOnly: true },
      class: new Held(),
      base: Object.create({ readOnly: true }) as object,
      vm: vm.runInContext("({ readOnly: true })", context) as object,
      "get-trap Proxy": trapHeld<object>({ readOnly: true }),
      "forwarding Proxy": new Proxy({ readOnly: true }, {}),
      "object over a get-trap Proxy": Object.create(trapHeld<object>({ readOnly: true })) as object,
      "Proxy that reports no prototype": new Proxy({}, { get: (_target, key) => (key === "readOnly" ? true : undefined), getPrototypeOf: () => null })
    };
    for (const [name, value] of Object.entries(shapes)) expect(annotationRead(value, "readOnly"), `${name}, ${CONTROL}`).toBe(true);
    expect(annotationRead({}, "readOnly"), CONTROL).toBeUndefined();
    expect(annotationRead(new Proxy({}, {}), "readOnly"), CONTROL).toBeUndefined();
    for (const mode of MODES) {
      const reads = await withPollution(mode.options({ readOnly: true }), async () => ({
        ...Object.fromEntries(Object.entries(shapes).map(([name, value]) => [name, annotationRead(value, "readOnly")])),
        plain: annotationRead({}, "readOnly"),
        "forwarding Proxy that does not hold it": annotationRead(new Proxy({}, {}), "readOnly")
      }));
      expect(reads, mode.name).toEqual({
        own: true, class: true, base: true, vm: true, "forwarding Proxy": true,
        "get-trap Proxy": UNDETERMINED, "object over a get-trap Proxy": UNDETERMINED, "Proxy that reports no prototype": UNDETERMINED,
        plain: undefined, "forwarding Proxy that does not hold it": UNDETERMINED
      });
    }
    // A Proxy's answer that differs from Object.prototype's data value is its own; under an accessor nothing is read.
    for (const mode of MODES) {
      const reads = await withPollution(mode.options({ readOnly: false }), async () => [annotationRead(shapes["get-trap Proxy"]!, "readOnly"), annotationRead(shapes["object over a get-trap Proxy"]!, "readOnly"), annotationRead(new Proxy({}, {}), "readOnly")]);
      expect(reads, `${mode.name} false`).toEqual(mode.name === "accessor" ? [UNDETERMINED, UNDETERMINED, UNDETERMINED] : [true, true, UNDETERMINED]);
    }
    vm.runInContext("Object.prototype.idempotent = true", context);
    expect(annotationRead(vm.runInContext("({})", context) as object, "idempotent"), "vm context").toBeUndefined();
    expect(annotationRead(new Proxy(vm.runInContext("({})", context) as object, {}), "idempotent"), "Proxy over a vm object").toBe(UNDETERMINED);
  });

  it("under an accessor on Object.prototype, neither the Proxy's trap nor the accessor runs", () => {
    const calls = { trap: 0, getter: 0 };
    const proxy = new Proxy({}, { get: () => { calls.trap += 1; return true; } });
    Object.defineProperty(Object.prototype, "readOnly", { get: () => { calls.getter += 1; return true; }, configurable: true });
    try {
      expect(annotationRead(proxy, "readOnly")).toBe(UNDETERMINED);
      expect(annotationRead({}, "readOnly")).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).readOnly;
    }
    expect(calls).toEqual({ trap: 0, getter: 0 });
  });

  it("the helpers: undetermined propagates from annotations and metadata, and maps to each decision's restrictive value", async () => {
    const every = ["text", "image", "audio", "video", "file", "event", "search_result"];
    const plain = tool({ readOnly: true, resultMedia: ["image"], metadata: { order: "serial" } });
    expect(toolAnnotation(plain, "readOnly"), CONTROL).toBe(true);
    expect(resultMediaRequiredBy(plain), CONTROL).toEqual(["image"]);
    expect(resultMediaRequiredBy(tool(undefined)), CONTROL).toEqual([]);
    expect(resultMediaRequiredBy(undefined), CONTROL).toEqual([]);
    expect(toolMetadataField(plain, "order"), CONTROL).toBe("serial");
    expect(heldMetadataField({ metadata: { flag: true } }, "flag"), CONTROL).toBe(true);
    expect(heldMetadataField(undefined, "flag"), CONTROL).toBeUndefined();
    const declared = { readOnly: true, resultMedia: ["image"], permissions: [] };
    const proxied = trapHeld<ToolDefinition>({ name: "t", annotations: declared });
    const proxyAnnotations = tool(trapHeld({ readOnly: true, resultMedia: ["image"], metadata: { order: "serial" } }));
    const forwarded = tool(new Proxy({ readOnly: true }, {}));
    const reads = () => ({
      annotations: toolAnnotationsRead(proxied),
      readOnly: toolAnnotation(proxied, "readOnly"),
      media: resultMediaRequiredBy(proxied),
      mediaOfProxyAnnotations: resultMediaRequiredBy(proxyAnnotations),
      mediaOfForwarded: resultMediaRequiredBy(forwarded),
      mediaOfPlain: resultMediaRequiredBy(plain),
      order: toolMetadataField(proxyAnnotations, "order"),
      held: heldMetadataField(trapHeld({ metadata: { flag: true } }), "flag"),
      heldPlain: heldMetadataField({}, "flag"),
      handedOn: handedOn(toolAnnotationsRead(proxied)),
      syscall: syscallAnnotations(proxied),
      syscallPlain: syscallAnnotations(tool(undefined))
    });
    const pollution = { annotations: {}, resultMedia: [], metadata: {}, flag: false };
    for (const mode of MODES) {
      const got = await withPollution(mode.options(pollution), async () => ({
        ...reads(),
        readOnlyOfProxyAnnotations: toolAnnotation(proxyAnnotations, "readOnly"),
        flagOfProxyMetadata: heldMetadataField({ metadata: trapHeld<JsonObject>({ flag: true }) }, "flag")
      }));
      // Every field polluted here but `flag` is an object on Object.prototype, and each trap answers an object for it, so
      // each such read is undetermined in every mode (at 286883c47 a data value let the trap's object count). The
      // forwarding Proxy's resultMedia is Object.prototype's own array. `readOnly` is not polluted, so the Proxy's answer
      // counts; the primitive `flag` the trap answers differs from the data value `false` and counts, and is undetermined
      // under an accessor.
      expect(got, mode.name).toEqual({
        annotations: UNDETERMINED, readOnly: UNDETERMINED, media: every, mediaOfProxyAnnotations: every, mediaOfForwarded: every, mediaOfPlain: ["image"],
        order: UNDETERMINED, held: UNDETERMINED, heldPlain: undefined, handedOn: undefined, syscall: declared, syscallPlain: undefined,
        readOnlyOfProxyAnnotations: true, flagOfProxyMetadata: mode.name === "accessor" ? UNDETERMINED : true
      });
    }
    expect(reads(), CONTROL).toEqual({
      annotations: declared, readOnly: true, media: ["image"], mediaOfProxyAnnotations: ["image"], mediaOfForwarded: [], mediaOfPlain: ["image"],
      order: "serial", held: true, heldPlain: undefined, handedOn: declared, syscall: declared, syscallPlain: undefined
    });
    expect(metadataField(UNDETERMINED, "order")).toBe(UNDETERMINED);
    expect(metadataField(undefined as JsonObject | undefined, "order")).toBeUndefined();
    expect([isOrUndetermined(UNDETERMINED, true), isOrUndetermined(true, true), isOrUndetermined(undefined, true), isOrUndetermined(false, true)]).toEqual([true, true, false, false]);
  });

  it("an object answer against an object Object.prototype holds is undetermined (a copying trap); a primitive answer, or one against a primitive, still counts", async () => {
    const definition = { name: "t", description: "t", inputSchema: { type: "object" }, execute: () => null };
    const copied = copying<object>({ ...definition });
    const ownAnnotations = copying<object>({ ...definition, annotations: { readOnly: true } });
    const silent = trapHeld<object>({ name: "t" }); // its trap answers undefined for annotations
    const objectAnswer = trapHeld<object>({ annotations: { readOnly: true } });
    const primitiveAnswer = trapHeld<object>({ flag: true });
    const reads = () => ({
      copied: annotationRead(copied, "annotations"),
      ownAnnotations: annotationRead(ownAnnotations, "annotations"),
      silent: annotationRead(silent, "annotations"),
      plain: annotationRead({ ...definition }, "annotations")
    });
    expect(reads(), CONTROL).toEqual({ copied: undefined, ownAnnotations: { readOnly: true }, silent: undefined, plain: undefined });
    for (const mode of DATA_MODES) {
      const got = await withPollution(mode.options({ annotations: { readOnly: true } }), async () => ({
        ...reads(),
        readOnly: toolAnnotation(copied as ToolDefinition, "readOnly"),
        media: resultMediaRequiredBy(copied as ToolDefinition),
        window: mediaWindowAnnotations(copied as ToolDefinition)?.resultMedia
      }));
      // At 286883c47 `copied` read as the copy, { readOnly: true }: the copy is not Object.prototype's object.
      expect(got, mode.name).toEqual({
        copied: UNDETERMINED, ownAnnotations: { readOnly: true }, silent: undefined, plain: undefined,
        readOnly: UNDETERMINED, media: ["text", "image", "audio", "video", "file", "event", "search_result"], window: ["text", "image", "audio", "video", "file", "event", "search_result"]
      });
      // An object Object.prototype holds against a primitive answer, and a primitive there against an object answer, count.
      expect(await withPollution(mode.options({ flag: { x: 1 } }), async () => annotationRead(primitiveAnswer, "flag")), `${mode.name}, object there, primitive answer`).toBe(true);
      expect(await withPollution(mode.options({ annotations: true }), async () => annotationRead(objectAnswer, "annotations")), `${mode.name}, primitive there, object answer`).toEqual({ readOnly: true });
      // A function is an object too: a trap may wrap one.
      expect(await withPollution(mode.options({ annotations: { readOnly: true } }), async () => annotationRead(trapHeld<object>({ annotations: () => null }), "annotations")), `${mode.name}, object there, function answer`).toBe(UNDETERMINED);
    }
    // A vm context's Object.prototype: the same rule, with that realm's object.
    const context = vm.createContext({});
    const target = vm.runInContext("({ name: 't' })", context) as object;
    const overVm = copying(target);
    const reportsNoPrototype = copying(target, { getPrototypeOf: () => null });
    expect(annotationRead(overVm, "annotations"), CONTROL).toBeUndefined();
    vm.runInContext("Object.prototype.annotations = { readOnly: true }", context);
    expect(annotationRead(overVm, "annotations"), "a copying trap over a vm object").toBe(UNDETERMINED);
    // Stated limit (tools.md): a Proxy whose getPrototypeOf trap does not report its target's own prototype is not
    // covered. Over the vm object, null or this realm's Object.prototype hides the context's Object.prototype, so the
    // answer, a copy of that context's object, counts. This realm's Object.prototype is checked (the chain-end step).
    expect(annotationRead(reportsNoPrototype, "annotations"), "documented limit, null").toEqual({ readOnly: true });
    expect(annotationRead(copying(target, { getPrototypeOf: () => Object.prototype }), "annotations"), "documented limit, this realm's Object.prototype").toEqual({ readOnly: true });
    expect(annotationRead(copying(target, { getPrototypeOf: () => ({}) }), "annotations"), "documented limit, a plain object of this realm").toEqual({ readOnly: true });
    // In this realm too: a trap that reports an object holding the field is taken for a base object, so the copy counts.
    // A trap that reports null there is covered by the chain-end step.
    for (const mode of MODES) {
      const got = await withPollution(mode.options({ annotations: { readOnly: true } }), async () => [
        annotationRead(copying<object>({ ...definition }, { getPrototypeOf: () => ({ annotations: undefined }) }), "annotations"),
        annotationRead(copying<object>({ ...definition }, { getPrototypeOf: () => null }), "annotations")
      ]);
      expect(got, `${mode.name}, documented limit in this realm; null is covered`).toEqual([{ readOnly: true }, UNDETERMINED]);
    }
  });

  it("mediaWindowAnnotations: the declared annotations, or, when they are undetermined, only resultMedia of every kind", async () => {
    const plain = tool({ readOnly: true, resultMediaRetention: "recent" });
    expect(mediaWindowAnnotations(plain), CONTROL).toEqual({ readOnly: true, resultMediaRetention: "recent" });
    expect(mediaWindowAnnotations(tool(undefined)), CONTROL).toBeUndefined();
    expect(mediaWindowAnnotations(undefined), CONTROL).toBeUndefined();
    const proxied = trapHeld<ToolDefinition>({ name: "t", annotations: { readOnly: true } });
    expect(mediaWindowAnnotations(proxied), CONTROL).toEqual({ readOnly: true });
    for (const mode of MODES) {
      const got = await withPollution(mode.options({ annotations: { title: "Inherited" }, resultMediaRetention: "recent" }), async () => {
        const window = mediaWindowAnnotations(proxied)!;
        return { resultMedia: window.resultMedia, retention: window.resultMediaRetention, frozen: Object.isFrozen(window), prototype: Object.getPrototypeOf(window) };
      });
      expect(got, mode.name).toEqual({ resultMedia: ["text", "image", "audio", "video", "file", "event", "search_result"], retention: undefined, frozen: true, prototype: null });
    }
  });
});
