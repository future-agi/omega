import { describe, expect, it } from "vitest";
import { withPollutionSync } from "../../../scripts/lib/pollution-harness.mjs";
import { declaredCopy, ownOptions } from "./own-options.js";

describe("ownOptions", () => {
  it("copies every own property into an object with no prototype", () => {
    const tag = Symbol("tag");
    const options: Record<PropertyKey, unknown> = { fullAccess: false, cwd: "work", [tag]: 1 };
    Object.defineProperty(options, "permissionController", { value: "own, not enumerable", enumerable: false });
    const copy = ownOptions(options, "options") as Record<PropertyKey, unknown>;
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(copy).not.toBe(options);
    expect({ fullAccess: copy.fullAccess, cwd: copy.cwd, tag: copy[tag], permissionController: copy.permissionController }).toEqual({
      fullAccess: false, cwd: "work", tag: 1, permissionController: "own, not enumerable"
    });
  });

  it("runs an own getter once and keeps its value", () => {
    let reads = 0;
    const copy = ownOptions({ get fullAccess() { reads += 1; return false; } }, "options");
    expect([copy.fullAccess, copy.fullAccess, reads]).toEqual([false, false, 1]);
  });

  it("gives an empty object with no prototype for undefined and null", () => {
    for (const value of [undefined, null]) {
      const copy = ownOptions<{ fullAccess?: boolean }>(value, "options");
      expect(Object.getPrototypeOf(copy)).toBeNull();
      expect(Reflect.ownKeys(copy)).toEqual([]);
    }
  });

  it("takes an object with no prototype", () => {
    const options = Object.assign(Object.create(null) as { fullAccess?: boolean }, { fullAccess: false });
    expect(ownOptions(options, "options").fullAccess).toBe(false);
  });

  it("never reads a field the object does not hold, whatever Object.prototype holds", () => {
    const copy = withPollutionSync({ mode: "value", fields: ["fullAccess"], values: { fullAccess: true } }, () => ownOptions<{ fullAccess?: boolean }>({}, "options"));
    expect(copy.fullAccess).toBeUndefined();
    expect(Object.hasOwn(copy, "fullAccess")).toBe(false);
  });

  it("refuses with a message that names the object and says why, whatever the object holds", () => {
    const message = (() => {
      try {
        ownOptions(Object.create({ hosts: ["127.0.0.1"] }) as object, "fetchUrlAllow");
        return "copied";
      } catch (error) {
        return error instanceof TypeError ? error.message : `other: ${String(error)}`;
      }
    })();
    expect(message).toBe(
      "fetchUrlAllow must be a plain object or one with no prototype: only its own fields are read, so a field only its prototype holds " +
        "would be ignored. Copy the fields into a plain object."
    );
  });

  it("refuses an object whose prototype is not Object.prototype or null with a TypeError that names it", () => {
    class Options {
      get fullAccess(): boolean {
        return false;
      }
    }
    const refused = [new Options(), Object.create({ fullAccess: false }), [], () => undefined].map((value) => {
      try {
        ownOptions(value as object, "createX options");
        return "copied";
      } catch (error) {
        return error instanceof TypeError ? error.message.slice(0, "createX options must be a plain object".length) : `other: ${String(error)}`;
      }
    });
    expect(refused).toEqual(Array(4).fill("createX options must be a plain object"));
  });
});

describe("declaredCopy", () => {
  it("copies the named fields an object holds itself or through its class or base object into an object with no prototype", () => {
    class Policy {
      get mode(): string { return "always"; }
    }
    const fromClass = Object.assign(new Policy(), { reason: "own" });
    const fromBase = Object.assign(Object.create({ mode: "on-risk" }) as object, { reason: "own" });
    const copies = [declaredCopy(fromClass, ["mode", "reason", "absent"]), declaredCopy(fromBase, ["mode", "reason", "absent"])];
    expect(copies.map((copy) => Object.getPrototypeOf(copy))).toEqual([null, null]);
    expect(copies.map((copy) => ({ ...copy }))).toEqual([{ mode: "always", reason: "own" }, { mode: "on-risk", reason: "own" }]);
    expect(copies.map((copy) => Object.hasOwn(copy, "absent"))).toEqual([false, false]);
  });

  it("never copies a field only Object.prototype holds, as a value or an accessor", () => {
    for (const mode of ["value", "accessor"] as const) {
      const copy = withPollutionSync({ mode, fields: ["mode"], values: { mode: "never" } }, () => declaredCopy({ reason: "own" } as { reason: string; mode?: string }, ["mode", "reason"]));
      expect({ ...copy }, mode).toEqual({ reason: "own" });
    }
  });
});
