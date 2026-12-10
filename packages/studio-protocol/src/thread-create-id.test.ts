import { expect, it } from "vitest";
import { parseStudioThreadCreate } from "./thread.js";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";

it.each(["a", "_", ":", "A09_.:-", "a".repeat(128)])("accepts caller thread id %s and both conflict policies", (threadId) => {
  for (const ifExists of ["raise", "do_nothing"]) expect(parseStudioThreadCreate({ threadId, ifExists })).toEqual({ threadId, ifExists });
});
it.each(["", ".a", "-a", "a/b", "a b", "a\n", "é", "a".repeat(129), null, 1, true])("rejects malformed caller id without echo: %j", (threadId) => {
  expect(() => parseStudioThreadCreate({ threadId })).toThrow(expect.objectContaining({ code: "invalid_request", details: { field: "threadId" } }));
});
it.each(["ignore", "", null, 1, true])("rejects malformed ifExists: %j", (ifExists) => {
  expect(() => parseStudioThreadCreate({ threadId: "valid", ifExists })).toThrow(expect.objectContaining({ details: { field: "ifExists" } }));
});
it("requires an id with ifExists and ignores inherited options", () => {
  expect(() => parseStudioThreadCreate({ ifExists: "do_nothing" })).toThrow(expect.objectContaining({ details: { field: "ifExists" } }));
  Object.defineProperty(Object.prototype, "threadId", { value: "inherited", configurable: true });
  Object.defineProperty(Object.prototype, "ifExists", { value: "do_nothing", configurable: true });
  try { expect(parseStudioThreadCreate({})).toEqual({}); }
  finally { Reflect.deleteProperty(Object.prototype, "threadId"); Reflect.deleteProperty(Object.prototype, "ifExists"); }
});
it("documents accepted and dependent create options in the schema", () => {
  const schema = STUDIO_COMPONENT_SCHEMAS.StudioThreadCreateRequest!;
  const root = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
  expect(validateStudioJsonSchema(schema, { threadId: "chosen", ifExists: "do_nothing" }, root)).toEqual([]);
  for (const body of [{ threadId: "-bad" }, { threadId: "a\n" }, { ifExists: "raise" }, { threadId: "ok", ifExists: "ignore" }])
    expect(validateStudioJsonSchema(schema, body, root).length).toBeGreaterThan(0);
});
