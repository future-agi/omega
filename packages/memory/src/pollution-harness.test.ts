import { describe, expect, it } from "vitest";
import { createMemoryEventLog } from "./event-log/index.js";
import { applyRetentionPolicy } from "./mgmt/index.js";
import {
  CONNECTION_AND_GATE_FIELDS,
  DEFAULT_POLLUTION_FIELDS,
  POLLUTION_MODES,
  assertObjectPrototypeClean,
  defaultPollutedValue,
  installPollution,
  objectPrototypeDescriptors,
  objectPrototypeSnapshot,
  pollutionActive,
  pollutionCases,
  readsAt,
  restoreAllPollution,
  restoreObjectPrototype,
  traceInheritedReads,
  withPollution,
  withPollutionSync
} from "../../../scripts/lib/pollution-harness.mjs";

// The harness itself: every mode answers or bends as documented, and Object.prototype is always clean afterwards.
// This file runs in the normal suite.

const read = (value: object, field: string): unknown => (value as Record<string, unknown>)[field];
function assign(value: object, field: string, assigned: unknown): void {
  (value as Record<string, unknown>)[field] = assigned;
}

describe("pollution harness", () => {
  it("value: an object without an own field reads the polluted value, and the restore takes it out", () => {
    const restore = installPollution({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } });
    try {
      expect(read({}, "orgId")).toBe("acme");
      expect(read({ orgId: "globex" }, "orgId")).toBe("globex");
      expect(read(Object.create(null) as object, "orgId")).toBeUndefined();
      expect(pollutionActive()).toBe(true);
    } finally {
      restore();
    }
    expect(read({}, "orgId")).toBeUndefined();
    expect(pollutionActive()).toBe(false);
    assertObjectPrototypeClean();
  });

  it("accessor: the getter answers and the setter swallows an assignment into a plain object", () => {
    const writes: string[] = [];
    withPollutionSync({ mode: "accessor", fields: ["orgId"], values: { orgId: "acme" }, onWrite: (write) => writes.push(String(write.value)) }, () => {
      const out: Record<string, unknown> = {};
      assign(out, "orgId", "globex");
      expect(Object.hasOwn(out, "orgId")).toBe(false);
      expect(out.orgId).toBe("acme");
      expect(JSON.stringify(out)).toBe("{}");
      const own: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      assign(own, "orgId", "globex");
      expect(JSON.stringify(own)).toBe('{"orgId":"globex"}');
    });
    expect(writes).toEqual(["globex"]);
    assertObjectPrototypeClean();
  });

  it("getter: an assignment into a plain object throws in strict code", () => {
    withPollutionSync({ mode: "getter", fields: ["orgId"] }, () => {
      expect(() => assign({}, "orgId", "x")).toThrow(TypeError);
      expect(read({}, "orgId")).toBe("p-poll-orgId");
    });
    expect(() => assign({}, "orgId", "x")).not.toThrow();
    assertObjectPrototypeClean();
  });

  it("toJSON: JSON.stringify leaves the fields out of plain objects, nested ones too, and keeps arrays and dates", () => {
    const value = { id: "r1", orgId: "acme", nested: { orgId: "acme", kept: 1 }, list: [{ orgId: "acme" }], at: new Date(0) };
    withPollutionSync({ mode: "toJSON", fields: ["orgId"] }, () => {
      expect(JSON.stringify(value)).toBe('{"id":"r1","nested":{"kept":1},"list":[{}],"at":"1970-01-01T00:00:00.000Z"}');
      expect(JSON.stringify(["a", 1])).toBe('["a",1]');
      expect(JSON.stringify(Object.assign(Object.create(null) as object, { orgId: "acme" }))).toBe('{"orgId":"acme"}');
    });
    expect(JSON.stringify(value)).toContain('"orgId":"acme"');
    assertObjectPrototypeClean();
  });

  it("withPollution restores when the callback throws or rejects", async () => {
    await expect(withPollution({ mode: "value", fields: ["workspaceId"] }, () => { throw new Error("boom"); })).rejects.toThrow("boom");
    assertObjectPrototypeClean();
    await expect(withPollution({ mode: "getter", fields: ["workspaceId"] }, async () => { await Promise.resolve(); throw new Error("later"); }))
      .rejects.toThrow("later");
    assertObjectPrototypeClean();
    expect(() => withPollutionSync({ mode: "accessor", fields: ["workspaceId"] }, () => { throw new Error("sync"); })).toThrow("sync");
    assertObjectPrototypeClean();
  });

  it("restoring an outer installation first also takes out the inner one; restores are idempotent", () => {
    const outer = installPollution({ mode: "value", fields: ["orgId"], values: { orgId: "outer" } });
    const inner = installPollution({ mode: "accessor", fields: ["orgId", "ownerId"], values: { orgId: "inner" } });
    expect(read({}, "orgId")).toBe("inner");
    outer();
    expect(read({}, "orgId")).toBeUndefined();
    expect(read({}, "ownerId")).toBeUndefined();
    inner();
    outer();
    assertObjectPrototypeClean();
  });

  it("a property Object.prototype already owns comes back exactly as it was", () => {
    const name = "pPollPreexisting";
    Object.defineProperty(Object.prototype, name, { configurable: true, enumerable: false, writable: false, value: 7 });
    try {
      const snapshot = objectPrototypeSnapshot();
      withPollutionSync({ mode: "getter", fields: [name], values: { [name]: 9 } }, () => expect(read({}, name)).toBe(9));
      expect(read({}, name)).toBe(7);
      assertObjectPrototypeClean(snapshot);
    } finally {
      Reflect.deleteProperty(Object.prototype, name);
    }
    assertObjectPrototypeClean();
  });

  it("refuses to replace Object.prototype's own methods or __proto__", () => {
    for (const field of ["__proto__", "toString", "hasOwnProperty", "constructor", ""]) {
      expect(() => installPollution({ mode: "value", fields: [field] })).toThrow(/refusing/u);
    }
    assertObjectPrototypeClean();
  });

  it("restoreAllPollution takes out every installation", () => {
    installPollution({ mode: "value", fields: ["orgId"] });
    installPollution({ mode: "toJSON", fields: ["orgId"] });
    restoreAllPollution();
    expect(pollutionActive()).toBe(false);
    assertObjectPrototypeClean();
  });

  it("assertObjectPrototypeClean names a pollution it did not install", () => {
    Object.defineProperty(Object.prototype, "pPollStray", { configurable: true, value: 1 });
    try {
      expect(() => assertObjectPrototypeClean()).toThrow(/added pPollStray/u);
    } finally {
      Reflect.deleteProperty(Object.prototype, "pPollStray");
    }
    assertObjectPrototypeClean();
  });

  it("traceInheritedReads reports each inherited read with its site, and readsAt finds them by file and function", async () => {
    function readsTheOrg(options: { readonly orgId?: string }): string | undefined {
      return options.orgId;
    }
    const traced = await traceInheritedReads(["orgId"], () => readsTheOrg({}), { values: { orgId: "acme" } });
    expect(traced.result).toBe("acme");
    expect(traced.reads).toHaveLength(1);
    expect(readsAt(traced.reads, "pollution-harness.test.ts", "readsTheOrg")).toHaveLength(1);
    expect(readsAt(traced.reads, "some-other-file.ts")).toHaveLength(0);
    const own = await traceInheritedReads(["orgId"], () => readsTheOrg(Object.assign(Object.create(null) as object, {})));
    expect(own.reads).toHaveLength(0);
    assertObjectPrototypeClean();
  });

  it("pollutionCases lists one case per mode and field, and one toJSON case", () => {
    const cases = pollutionCases(["orgId", "ownerId"]);
    expect(cases.map((entry) => entry.name)).toEqual([
      "value Object.prototype.orgId", "value Object.prototype.ownerId", "accessor Object.prototype.orgId",
      "accessor Object.prototype.ownerId", "getter Object.prototype.orgId", "getter Object.prototype.ownerId",
      "toJSON leaving out orgId, ownerId"
    ]);
    expect(POLLUTION_MODES).toEqual(["value", "accessor", "getter", "toJSON"]);
    expect(DEFAULT_POLLUTION_FIELDS).toContain("maxEventsPerKind");
  });

  it("value with enumerable: true installs exactly what a JSON __proto__ merge does, which for...in sees", () => {
    // A naive deep merge of parsed JSON: the classic way a request body pollutes Object.prototype.
    const merge = (target: Record<string, unknown>, source: Record<string, unknown>): void => {
      for (const key of Object.keys(source)) {
        const value = source[key];
        if (value !== null && typeof value === "object") merge((target[key] ?? (target[key] = {})) as Record<string, unknown>, value as Record<string, unknown>);
        else target[key] = value;
      }
    };
    const inherited = (field: string): string[] => {
      const keys: string[] = [];
      for (const key in {}) if (key === field) keys.push(key);
      return keys;
    };
    let merged: PropertyDescriptor | undefined;
    try {
      merge({}, JSON.parse('{"__proto__":{"pPollMerged":"acme"}}') as Record<string, unknown>);
      merged = Object.getOwnPropertyDescriptor(Object.prototype, "pPollMerged");
      expect(inherited("pPollMerged")).toEqual(["pPollMerged"]);
    } finally {
      Reflect.deleteProperty(Object.prototype, "pPollMerged");
    }
    expect(merged).toEqual({ value: "acme", writable: true, enumerable: true, configurable: true });
    const harnessDescriptor = withPollutionSync({ mode: "value", enumerable: true, fields: ["pPollMerged"], values: { pPollMerged: "acme" } }, () => {
      expect(inherited("pPollMerged")).toEqual(["pPollMerged"]);
      return Object.getOwnPropertyDescriptor(Object.prototype, "pPollMerged");
    });
    expect(harnessDescriptor).toEqual(merged);
    // The default value mode stays non-enumerable: for...in does not see it.
    withPollutionSync({ mode: "value", fields: ["pPollMerged"] }, () => expect(inherited("pPollMerged")).toEqual([]));
    assertObjectPrototypeClean();
  });

  it("restoreObjectPrototype contains a stray pollution: added keys go, changed ones come back exactly", () => {
    const descriptors = objectPrototypeDescriptors();
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toString");
    let message = "";
    let stuck: string[] = ["not run"];
    // No matcher runs while Object.prototype.toString is bent (vitest's own type checks call it).
    try {
      (Object.prototype as Record<string, unknown>).pPollStray = 1;
      Object.defineProperty(Object.prototype, "pPollStrayAccessor", { configurable: true, get: () => "acme" });
      Object.defineProperty(Object.prototype, "toString", { configurable: true, writable: true, enumerable: false, value: () => "bent" });
      installPollution({ mode: "getter", fields: ["orgId"] });
      try {
        assertObjectPrototypeClean();
      } catch (error) {
        message = (error as Error).message;
      }
    } finally {
      stuck = restoreObjectPrototype(descriptors);
    }
    for (const problem of [/added pPollStray \(/u, /added pPollStrayAccessor \(/u, /changed toString \(/u, /added orgId \(/u]) expect(message).toMatch(problem);
    expect(stuck).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(Object.prototype, "toString")).toEqual(original);
    expect(pollutionActive()).toBe(false);
    assertObjectPrototypeClean();
  });

  it("default polluted values are valid for the fields' own checks (a value-mode run is not just a refusal)", () => {
    expect(defaultPollutedValue("tierFloor")).toBe("durable");
    const log = createMemoryEventLog({ now: () => "2026-07-10T00:00:00.000Z" });
    const policy = { rules: { agent: { tierFloor: defaultPollutedValue("tierFloor"), maxAgeMs: defaultPollutedValue("maxAgeMs") } } };
    expect(() => applyRetentionPolicy(log, policy as never, { now: () => "2026-07-10T00:00:00.000Z" })).not.toThrow();
    expect(defaultPollutedValue("scope")).toBe("workspace");
    expect(defaultPollutedValue("binding")).toEqual({ scope: "workspace", workspaceId: "p-poll-workspaceId" });
    for (const field of ["url", "endpoint"]) expect(new URL(String(defaultPollutedValue(field))).host).toBe("127.0.0.1:9");
    expect(defaultPollutedValue("host")).toBe("127.0.0.1");
    expect(CONNECTION_AND_GATE_FIELDS).toContain("keyPrefix");
    expect(DEFAULT_POLLUTION_FIELDS.some((field) => CONNECTION_AND_GATE_FIELDS.includes(field))).toBe(false);
  });
});
