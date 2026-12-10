// The published resumeRun `command` schema says what parseStudioResumeRequest accepts: at least one field, a non-null
// resume, a goto within the bounds the agent's process takes (256 targets, names of up to 120 characters), where a
// target is a node name or a native Send {node, input}, and an update that is an object or a list of [key, value] pairs.
import { describe, expect, it } from "vitest";
import { parseStudioResumeRequest, parseStudioRunCommandRequest } from "../run.js";
import { STUDIO_RUN_COMPONENT_SCHEMAS } from "./components-runs.js";
import { validateStudioJsonSchema } from "./json-schema.js";

const command = (STUDIO_RUN_COMPONENT_SCHEMAS.StudioResumeRequest as { properties: Record<string, any> }).properties.command;
const accepts = (value: unknown): boolean => {
  try { parseStudioResumeRequest({ checkpointId: "c", command: value }); return true; } catch { return false; }
};

describe("resumeRun command schema matches its parser", () => {
  it("needs one field and refuses a null resume", () => {
    expect(command.minProperties).toBe(1);
    expect(accepts({})).toBe(false);
    expect(command.properties.resume.type).not.toContain("null");
    expect([...command.properties.resume.type].sort()).toEqual(["array", "boolean", "number", "object", "string"]);
    expect(accepts({ resume: null })).toBe(false);
    for (const resume of ["a", 1, true, {}, []]) expect(accepts({ resume }), JSON.stringify(resume)).toBe(true);
  });

  it("bounds goto at 256 names of up to 120 characters, as breakpoints are", () => {
    const [one, send, many] = command.properties.goto.anyOf;
    expect(command.properties.goto.anyOf).toHaveLength(3);
    expect(one).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(send).toMatchObject({ type: "object", required: ["node", "input"], additionalProperties: false, properties: { node: one } });
    expect(many).toMatchObject({ type: "array", minItems: 1, maxItems: 256, items: { anyOf: [one, send] } });
    const names = (count: number) => Array.from({ length: count }, (_, index) => `n${index}`);
    expect(accepts({ goto: names(256) })).toBe(true);
    expect(accepts({ goto: names(257) })).toBe(false);
    expect(accepts({ goto: "x".repeat(120) })).toBe(true);
    expect(accepts({ goto: "x".repeat(121) })).toBe(false);
    expect(accepts({ goto: ["a", "x".repeat(121)] })).toBe(false);
  });

  it("takes goto Send targets {node, input} and update [key, value] pairs, as the schema says", () => {
    // minProperties (checked above) is outside the validator's subset; every row here has a field.
    const { minProperties: _minProperties, ...shape } = command;
    const schemaAccepts = (value: unknown): boolean => validateStudioJsonSchema(shape, value).length === 0;
    const rows: Array<[unknown, boolean]> = [
      [{ goto: { node: "late", input: { total: 3 } } }, true],
      [{ goto: { node: "late", input: null } }, true],
      [{ goto: ["alternate", { node: "late", input: [1, "two"] }] }, true],
      [{ resume: "x", goto: [{ node: "late", input: "scalar" }], update: [["steps", ["a"]], ["total", 2]] }, true],
      [{ update: [] }, false],
      [{ update: [], goto: [] }, false],
      [{ resume: "x", update: [] }, true],
      [{ goto: "late", update: [] }, true],
      [{ update: [["total", 1]] }, true],
      [{ update: { total: 1 } }, true],
      [{ goto: { node: "late" } }, false],
      [{ goto: { input: {} } }, false],
      [{ goto: { node: "late", input: {}, extra: 1 } }, false],
      [{ goto: { node: 7, input: {} } }, false],
      [{ goto: { node: "", input: {} } }, false],
      [{ goto: { node: "  ", input: {} } }, false],
      [{ goto: [" "] }, false],
      [{ goto: { node: "x".repeat(121), input: {} } }, false],
      [{ goto: ["late", { node: "x".repeat(121), input: {} }] }, false],
      [{ goto: Array.from({ length: 257 }, (_, index) => ({ node: `n${index}`, input: {} })) }, false],
      [{ goto: Array.from({ length: 256 }, (_, index) => ({ node: `n${index}`, input: {} })) }, true],
      [{ update: [["total", 1, 2]] }, false],
      [{ update: [["total"]] }, false],
      [{ update: [[1, 2]] }, false],
      [{ update: [["", 2]] }, false],
      [{ update: ["total"] }, false],
      [{ update: "total" }, false]
    ];
    for (const [value, accepted] of rows) {
      expect(accepts(value), JSON.stringify(value)).toBe(accepted);
      expect(schemaAccepts(value), JSON.stringify(value)).toBe(accepted);
    }
  });

  it("refuses a command whose only effect is an empty update list with a 400 before dispatch, as the bridge does", () => {
    for (const value of [{ update: [] }, { update: [], goto: [] }]) {
      expect(() => parseStudioResumeRequest({ checkpointId: "c", command: value }), JSON.stringify(value))
        .toThrow(expect.objectContaining({ code: "invalid_run", status: 400 }));
    }
    expect(accepts({ update: {} })).toBe(false);
    expect(accepts({ update: {}, goto: "late" })).toBe(true);
  });

  it("takes an empty update beside a resume as a no-op, in either form", () => {
    for (const update of [[], {}]) {
      expect(accepts({ resume: "x", update }), JSON.stringify(update)).toBe(true);
      expect(accepts({ resume: "x", update, goto: "late" }), JSON.stringify(update)).toBe(true);
    }
  });

  it("takes a repeated update key, as LangGraph does: whether the channel can take it is the entry's rule, not the shape's", () => {
    for (const update of [[["a", 1], ["a", 2]], [["a", 1], ["b", 2], ["a", 3]]]) {
      expect(accepts({ resume: "x", update }), JSON.stringify(update)).toBe(true);
      expect(() => parseStudioRunCommandRequest({ command: { resume: "x", update, goto: "late" } }), JSON.stringify(update)).not.toThrow();
    }
    expect(accepts({ resume: "x", update: [["a", 1], ["b", 2]] })).toBe(true);
  });
});
