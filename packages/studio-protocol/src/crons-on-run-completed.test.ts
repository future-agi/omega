import { describe, expect, it } from "vitest";
import { parseStudioCronCreate, parseStudioCronSchedule, parseStudioEntryRunRequest, StudioCronError } from "./index.js";

const body = { schedule: "@hourly", entry: "greet", input: { name: "Ada" }, metadata: { team: "ops" } };
const runBody = { entry: body.entry, input: body.input, metadata: body.metadata };

function refusal(value: unknown): StudioCronError {
  try { parseStudioCronCreate(value); } catch (error) {
    if (error instanceof StudioCronError) return error;
    throw error;
  }
  throw new Error("expected the cron create to be refused");
}

describe("cron onRunCompleted", () => {
  it("accepts keep with newThread and excludes the policy from the run body", () => {
    const parsed = parseStudioCronCreate({ ...body, newThread: true, onRunCompleted: "keep" });
    expect(parsed).toMatchObject({ newThread: true, onRunCompleted: "keep" });
    expect(parsed.runBody).toEqual(runBody);
    expect(parsed.run).toEqual(parseStudioEntryRunRequest(runBody));
    expect(parsed.run).not.toHaveProperty("onRunCompleted");
  });

  it("keeps the existing default when onRunCompleted is omitted", () => {
    const omitted = parseStudioCronCreate({ ...body, newThread: true });
    expect(omitted).toEqual({
      schedule: parseStudioCronSchedule(body.schedule), newThread: true,
      run: parseStudioEntryRunRequest(runBody), runBody
    });
    expect(parseStudioCronCreate({ ...body, newThread: true, onRunCompleted: "keep" }))
      .toEqual({ ...omitted, onRunCompleted: "keep" });
  });

  it("accepts delete with newThread and excludes the policy from the run body", () => {
    const parsed = parseStudioCronCreate({ ...body, newThread: true, onRunCompleted: "delete" });
    expect(parsed).toMatchObject({ newThread: true, onRunCompleted: "delete" });
    expect(parsed.runBody).toEqual(runBody);
    expect(parsed.run).toEqual(parseStudioEntryRunRequest(runBody));
    expect(parsed.run).not.toHaveProperty("onRunCompleted");
  });

  it("refuses onRunCompleted without newThread true", () => {
    for (const mode of [{}, { newThread: false }]) {
      for (const onRunCompleted of ["keep", "delete"]) {
        expect(refusal({ ...body, ...mode, onRunCompleted })).toMatchObject({
          name: "StudioCronError", code: "invalid_cron", status: 400,
          message: "onRunCompleted requires newThread: true.", details: { field: "onRunCompleted" }
        });
      }
    }
  });

  it("refuses unknown onRunCompleted values with the field's validation sentence", () => {
    for (const onRunCompleted of ["archive", "KEEP", "", " keep ", 1, true, null, {}, []]) {
      expect(refusal({ ...body, newThread: true, onRunCompleted })).toMatchObject({
        name: "StudioCronError", code: "invalid_cron", status: 400,
        message: 'onRunCompleted must be "keep" or "delete".', details: { field: "onRunCompleted" }
      });
    }
  });

  it("refuses an undefined onRunCompleted as a non-JSON request before field validation", () => {
    expect(refusal({ ...body, newThread: true, onRunCompleted: undefined })).toMatchObject({
      name: "StudioCronError", code: "invalid_cron", message: "cron request must be a JSON object."
    });
  });

  it("parses old payloads unchanged in stateless and fresh-thread modes", () => {
    for (const mode of [{}, { newThread: false }, { newThread: true }]) {
      expect(parseStudioCronCreate({ ...body, ...mode })).toEqual({
        schedule: parseStudioCronSchedule(body.schedule), newThread: mode.newThread === true,
        run: parseStudioEntryRunRequest(runBody), runBody
      });
    }
    expect(parseStudioCronCreate({ schedule: "* * * * *", input: 1 })).toEqual({
      schedule: parseStudioCronSchedule("* * * * *"), newThread: false,
      run: parseStudioEntryRunRequest({ input: 1 }), runBody: { input: 1 }
    });
  });
});
