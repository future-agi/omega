import { describe, expect, it } from "vitest";
import { parseStudioCronCreate, parseStudioCronSchedule, StudioCronError } from "./index.js";

const body = { schedule: "@hourly", entry: "greet", input: { name: "Ada" } };

function refusal(value: unknown): StudioCronError {
  try { parseStudioCronCreate(value); } catch (error) {
    if (error instanceof StudioCronError) return error;
    throw error;
  }
  throw new Error("expected the completion policy to be refused");
}

describe("cron completion policy", () => {
  it("accepts keep and delete only as cron controls, not run fields", () => {
    for (const onRunCompleted of ["keep", "delete"] as const) {
      const parsed = parseStudioCronCreate({ ...body, newThread: true, onRunCompleted });
      expect(parsed).toMatchObject({ newThread: true, onRunCompleted });
      expect(parsed.runBody).toEqual({ entry: body.entry, input: body.input });
      expect(parsed.run).not.toHaveProperty("onRunCompleted");
    }
  });

  it("rejects unknown completion policies with the field's validation sentence", () => {
    for (const onRunCompleted of ["archive", "DELETE", "", null, true, 1, {}, []]) {
      expect(refusal({ ...body, newThread: true, onRunCompleted })).toMatchObject({
        code: "invalid_cron", status: 400, details: { field: "onRunCompleted" },
        message: 'onRunCompleted must be "keep" or "delete".'
      });
    }
  });

  it("rejects completion policies without newThread true", () => {
    for (const onRunCompleted of ["keep", "delete"]) {
      for (const mode of [{}, { newThread: false }]) {
        expect(refusal({ ...body, ...mode, onRunCompleted })).toMatchObject({
          code: "invalid_cron", status: 400, details: { field: "onRunCompleted" },
          message: "onRunCompleted requires newThread: true."
        });
      }
    }
  });

  it("parses legacy threadless and new-thread payloads without adding a completion field", () => {
    const runBody = { entry: body.entry, input: body.input };
    const legacy = parseStudioCronCreate(body);
    expect(legacy).toEqual({ schedule: parseStudioCronSchedule(body.schedule), newThread: false, run: legacy.run, runBody });
    expect(parseStudioCronCreate({ ...body, newThread: false })).toEqual(legacy);
    expect(parseStudioCronCreate({ ...body, newThread: true })).toEqual({ ...legacy, newThread: true });
  });
});
