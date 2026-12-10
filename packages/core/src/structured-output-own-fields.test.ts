import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, jsonObjectOutput, jsonObjectSchema } from "./framework.js";
import type { JsonObject, JsonValue, ModelProvider } from "./types.js";

function appReturning(value: JsonValue) {
  const generate = vi.fn(async () => ({ content: JSON.stringify(value) }));
  const provider: ModelProvider = { id: "own-fields-output-fixture", supports: ["text"], generate };
  const app = createOmega({
    providers: [provider],
    agents: [agent({ name: "Extract", instructions: "Return JSON.", model: provider.id, tools: [], memory: false })]
  });
  return { app, generate };
}

describe.each(["constructor", "toString"] as const)("runJson own field %s", (key) => {
  it("accepts an absent optional field with repairs disabled", async () => {
    const { app, generate } = appReturning({});
    const output = jsonObjectOutput({ [key]: "string" }, { required: [] });
    const result = await app.runJson("Extract the name if present.", { output, maxRepairs: 0 });

    expect(result.json).toEqual({});
    expect(result.value).toEqual({});
    expect(Object.keys(result.value)).toEqual([]);
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not spend a default repair turn on an absent optional field", async () => {
    const { app, generate } = appReturning({});
    const output = jsonObjectOutput({ [key]: "string" }, { required: [] });
    const result = await app.runJson("Extract the name if present.", { output });

    expect(result.value).toEqual({});
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects a missing required field even without a property schema", async () => {
    const { app, generate } = appReturning({});
    const output: JsonObject = { type: "object", required: [key] };

    await expect(app.runJson("Extract the name.", { output, maxRepairs: 0 })).rejects.toMatchObject({
      kind: "validation",
      errors: [`$.${key} is required`],
      repairs: 0
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("reports an absent builder-required field as missing, not as an inherited function", async () => {
    const { app, generate } = appReturning({});
    const output = jsonObjectOutput({ [key]: "string" });

    await expect(app.runJson("Extract the name.", { output, maxRepairs: 0 })).rejects.toMatchObject({
      kind: "validation",
      errors: [`$.${key} is required`],
      repairs: 0
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each(["optional", "required"] as const)("accepts a valid own %s field", async (mode) => {
    const value = { [key]: "fixture-name" };
    const { app, generate } = appReturning(value);
    const output = jsonObjectOutput({ [key]: "string" }, { required: mode === "optional" ? [] : [key] });
    const result = await app.runJson("Extract the name.", { output, maxRepairs: 0 });

    expect(result.json).toEqual(value);
    expect(result.value).toEqual(value);
    expect(Object.keys(result.value)).toEqual([key]);
    expect(result.value[key]).toBe("fixture-name");
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each(["optional", "required"] as const)("still validates an invalid own %s field", async (mode) => {
    const { app, generate } = appReturning({ [key]: 17 });
    const output = jsonObjectOutput({ [key]: "string" }, { required: mode === "optional" ? [] : [key] });

    await expect(app.runJson("Extract the name.", { output, maxRepairs: 0 })).rejects.toMatchObject({
      kind: "validation",
      errors: [`$.${key} must be string, received number`],
      repairs: 0
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("skips an absent optional field in an object inside an array", async () => {
    const { app, generate } = appReturning([{}]);
    const output: JsonObject = {
      type: "array",
      items: jsonObjectSchema({ [key]: "string" }, { required: [] })
    };
    const result = await app.runJson("Extract the names if present.", { output, maxRepairs: 0 });

    expect(result.json).toEqual([{}]);
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects an absent required field in an object inside an array", async () => {
    const { app, generate } = appReturning([{}]);
    const output: JsonObject = { type: "array", items: { type: "object", required: [key] } };

    await expect(app.runJson("Extract the names.", { output, maxRepairs: 0 })).rejects.toMatchObject({
      kind: "validation",
      errors: [`$[0].${key} is required`],
      repairs: 0
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe("runJson own-field controls", () => {
  it("still accepts an ordinary absent optional field", async () => {
    const { app, generate } = appReturning({});
    const output = jsonObjectOutput({ label: "string" }, { required: [] });
    const result = await app.runJson("Extract the label if present.", { output, maxRepairs: 0 });

    expect(result.value).toEqual({});
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("still rejects an ordinary absent required field", async () => {
    const { app, generate } = appReturning({});
    const output = jsonObjectOutput({ label: "string" });

    await expect(app.runJson("Extract the label.", { output, maxRepairs: 0 })).rejects.toMatchObject({
      kind: "validation",
      errors: ["$.label is required"],
      repairs: 0
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("still refuses an undeclared own field even when its name is on Object.prototype", async () => {
    const { app, generate } = appReturning({ constructor: "fixture-name" });
    const output = jsonObjectOutput({ label: "string" }, { required: [] });

    await expect(app.runJson("Extract the label if present.", { output, maxRepairs: 0 })).rejects.toMatchObject({
      kind: "validation",
      errors: ["$.constructor is not allowed"],
      repairs: 0
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
