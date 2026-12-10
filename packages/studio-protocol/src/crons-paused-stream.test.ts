// A cron create body: `paused` (the cron is created without a next run and fires nothing until it is resumed) and the
// stream fields `streamMode`, `streamSubgraphs` and `streamResumable`, which each firing carries into the run it starts
// and which the run records. `paused` is a cron control, so it is not part of the run request. The stream fields are
// taken only on a cron's body (create and update) and on the run request a firing sends; a run started directly reads
// its stream from the stream's query, so a body that names them there is refused.
import { describe, expect, it } from "vitest";
import { parseStudioCronCreate, parseStudioCronUpdate, parseStudioEntryRunRequest, StudioCronError, StudioProtocolError } from "./index.js";

const body = { schedule: "@hourly", entry: "greet", input: { name: "Ada" } };
const STREAM = { streamMode: ["values", "updates"], streamSubgraphs: false, streamResumable: true };

function refusal(value: unknown): StudioCronError | StudioProtocolError {
  try { parseStudioCronCreate(value); } catch (error) {
    if (error instanceof StudioCronError || error instanceof StudioProtocolError) return error;
    throw error;
  }
  throw new Error("expected the cron create to be refused");
}

describe("cron create: paused", () => {
  it("takes paused: true as a cron control that is not part of the run request", () => {
    const parsed = parseStudioCronCreate({ ...body, paused: true });
    expect(parsed.paused).toBe(true);
    expect(parsed.runBody).toEqual({ entry: "greet", input: { name: "Ada" } });
    expect(parsed.run).toEqual(parseStudioEntryRunRequest({ entry: "greet", input: { name: "Ada" } }));
    expect(parsed.run).not.toHaveProperty("paused");
  });

  it("creates a running cron when paused is false or omitted", () => {
    expect(parseStudioCronCreate({ ...body, paused: false }).paused).not.toBe(true);
    expect(parseStudioCronCreate(body).paused).not.toBe(true);
    expect(parseStudioCronCreate({ ...body, paused: false }).runBody).not.toHaveProperty("paused");
  });

  it("takes paused with newThread and onRunCompleted", () => {
    const parsed = parseStudioCronCreate({ ...body, paused: true, newThread: true, onRunCompleted: "delete" });
    expect(parsed).toMatchObject({ paused: true, newThread: true, onRunCompleted: "delete" });
    expect(parsed.runBody).not.toHaveProperty("paused");
  });

  it.each([["a string", "yes"], ["a number", 1], ["null", null], ["an object", {}], ["an array", [true]]])("refuses paused as %s, naming the field", (_label, value) => {
    const error = refusal({ ...body, paused: value });
    expect(error).toBeInstanceOf(StudioCronError);
    expect(error.code).toBe("invalid_cron");
    expect(error.status).toBe(400);
    expect(error.message).toBe("paused must be true or false.");
    expect(error.details).toEqual({ field: "paused" });
  });
});

describe("cron create: stream fields reach the run request", () => {
  it("keeps streamMode, streamSubgraphs and streamResumable in the run body and the parsed run request", () => {
    const parsed = parseStudioCronCreate({ ...body, ...STREAM });
    expect(parsed.runBody).toEqual({ entry: "greet", input: { name: "Ada" }, ...STREAM });
    expect(parsed.run).toMatchObject(STREAM);
    expect(parsed.run).toEqual(parseStudioEntryRunRequest({ entry: "greet", input: { name: "Ada" }, ...STREAM }, { streamFields: "cron" }));
  });

  it("takes each field alone", () => {
    expect(parseStudioCronCreate({ ...body, streamMode: ["messages"] }).runBody).toMatchObject({ streamMode: ["messages"] });
    expect(parseStudioCronCreate({ ...body, streamSubgraphs: true }).runBody).toMatchObject({ streamSubgraphs: true });
    expect(parseStudioCronCreate({ ...body, streamResumable: false }).runBody).toMatchObject({ streamResumable: false });
    expect(parseStudioCronCreate({ ...body, streamResumable: false }).run).toMatchObject({ streamResumable: false });
  });

  it("takes every stream mode the run stream takes", () => {
    const modes = ["values", "updates", "messages", "custom", "debug", "events", "tasks", "checkpoints"];
    expect(parseStudioCronCreate({ ...body, streamMode: modes }).runBody).toMatchObject({ streamMode: modes });
  });

  it("takes the stream fields together with paused", () => {
    const parsed = parseStudioCronCreate({ ...body, ...STREAM, paused: true });
    expect(parsed.paused).toBe(true);
    expect(parsed.runBody).toEqual({ entry: "greet", input: { name: "Ada" }, ...STREAM });
  });

  it.each([
    ["an unknown mode", { streamMode: ["bogus"] }, "streamMode"],
    ["an empty list", { streamMode: [] }, "streamMode"],
    ["a bare string", { streamMode: "values" }, "streamMode"],
    ["a non-string mode", { streamMode: [1] }, "streamMode"],
    ["a null list", { streamMode: null }, "streamMode"],
    ["a non-boolean streamSubgraphs", { streamSubgraphs: "no" }, "streamSubgraphs"],
    ["a null streamSubgraphs", { streamSubgraphs: null }, "streamSubgraphs"],
    ["a non-boolean streamResumable", { streamResumable: 1 }, "streamResumable"]
  ])("refuses %s, naming the field", (_label, fields, field) => {
    const error = refusal({ ...body, ...fields });
    expect(error.code).toBe("invalid_run");
    expect(error.status).toBe(400);
    expect(error.details).toMatchObject({ field });
  });

  it("takes the fields on the run request a cron firing sends, and refuses the same bad values there", () => {
    expect(parseStudioEntryRunRequest({ input: "hi", ...STREAM }, { streamFields: "cron" })).toMatchObject(STREAM);
    expect(() => parseStudioEntryRunRequest({ input: "hi", streamMode: ["bogus"] }, { streamFields: "cron" })).toThrow(StudioProtocolError);
    expect(() => parseStudioEntryRunRequest({ input: "hi", streamResumable: "yes" }, { streamFields: "cron" })).toThrow(StudioProtocolError);
  });
});

describe("a run started directly: the stream fields are not part of its request", () => {
  it.each(["streamMode", "streamSubgraphs", "streamResumable"] as const)("refuses %s as a field the run request has not", (field) => {
    let caught: unknown;
    try { parseStudioEntryRunRequest({ input: "hi", [field]: STREAM[field] }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StudioProtocolError);
    expect(caught).toMatchObject({ code: "invalid_run", status: 400, details: { field } });
    expect((caught as Error).message).toBe(`run request has no field ${field}`);
  });

  it("says on a run stream that the stream modes come from its query", () => {
    let caught: unknown;
    try { parseStudioEntryRunRequest({ input: "hi", streamMode: ["values"] }, { streamFields: "stream" }); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "invalid_run", status: 400, details: { field: "streamMode" } });
    expect((caught as Error).message).toMatch(/query/);
    expect((caught as Error).message).toMatch(/\?streamMode=/);
  });
});

describe("cron update: the stream fields", () => {
  it("takes them, each alone or together", () => {
    expect(parseStudioCronUpdate(STREAM)).toMatchObject(STREAM);
    expect(parseStudioCronUpdate({ streamMode: ["messages"] })).toEqual({ streamMode: ["messages"] });
    expect(parseStudioCronUpdate({ streamSubgraphs: true, paused: true })).toEqual({ streamSubgraphs: true, paused: true });
  });

  it.each([
    ["an unknown mode", { streamMode: ["bogus"] }, "streamMode"],
    ["an empty list", { streamMode: [] }, "streamMode"],
    ["a non-boolean streamResumable", { streamResumable: "no" }, "streamResumable"]
  ])("refuses %s, naming the field", (_label, fields, field) => {
    let caught: unknown;
    try { parseStudioCronUpdate(fields); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ status: 400, details: { field } });
  });
});
