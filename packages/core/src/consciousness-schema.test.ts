import { describe, it, expect } from "vitest";
import { createConsciousnessSchema } from "./consciousness-schema.js";

describe("consciousness-schema — safe transfer across engine updates", () => {
  it("treats an un-versioned mind as v0 and migrates it to current", () => {
    const schema = createConsciousnessSchema({
      currentVersion: 1,
      migrations: { 0: (c) => ({ ...c, identity: (c.identity as string) ?? "anon" }) },
    });
    const { value, migratedFrom } = schema.migrate({ memory: ["m"], learnings: [], generation: 2 });
    expect(migratedFrom).toBe(0);
    expect(value.schemaVersion).toBe(1);
    expect(value.generation).toBe(2);
    expect(value.memory).toEqual(["m"]);
  });

  it("applies an ordered migration chain v0→v1→v2", () => {
    const schema = createConsciousnessSchema({
      currentVersion: 2,
      migrations: { 0: (c) => ({ ...c, addedAtV1: true }), 1: (c) => ({ ...c, addedAtV2: true }) },
    });
    const { value } = schema.migrate({ schemaVersion: 0, identity: "x", generation: 0, memory: [], learnings: [] });
    expect(value.schemaVersion).toBe(2);
    expect(value.addedAtV1).toBe(true);
    expect(value.addedAtV2).toBe(true);
  });

  it("FAILS LOUDLY when a migration step is missing (never silently drops the mind)", () => {
    const schema = createConsciousnessSchema({ currentVersion: 2, migrations: { 0: (c) => c } }); // missing 1→2
    expect(() => schema.migrate({ schemaVersion: 0, identity: "x", generation: 0, memory: [], learnings: [] })).toThrow(/v1 → v2/);
  });

  it("is a no-op when already at the current version", () => {
    const schema = createConsciousnessSchema({ currentVersion: 1 });
    const { value, migratedFrom } = schema.migrate({ schemaVersion: 1, identity: "x", generation: 5, memory: ["a"], learnings: ["l"] });
    expect(migratedFrom).toBe(1);
    expect(value.generation).toBe(5);
    expect(value.identity).toBe("x");
  });

  it("refuses to downgrade a mind from a NEWER engine", () => {
    const schema = createConsciousnessSchema({ currentVersion: 1 });
    expect(() => schema.migrate({ schemaVersion: 5 })).toThrow(/NEWER engine/);
  });

  it("coerces missing required fields to safe defaults", () => {
    const schema = createConsciousnessSchema({ currentVersion: 0 });
    const { value } = schema.migrate({});
    expect(value).toMatchObject({ schemaVersion: 0, memory: [], learnings: [], identity: "", generation: 0 });
  });
});
