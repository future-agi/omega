// The version request schema and the parser agree on names: a name of only whitespace is refused by both.
import { expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { parseStudioPresetVersionRequest } from "./presets.js";

const root = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const refused = (run: () => unknown) => {
  try { run(); } catch (error) { return (error as { details?: { field?: string } }).details?.field; }
  return undefined;
};

it.each([" ", "\t", "  \n "])("refuses a whitespace-only name %j in the version schema as the parser does", (name) => {
  expect(refused(() => parseStudioPresetVersionRequest({ name }))).toBe("name");
  expect(validateStudioJsonSchema(STUDIO_COMPONENT_SCHEMAS.StudioPresetVersionRequest!, { name }, root)).not.toEqual([]);
});

it("accepts a version name with surrounding spaces in both", () => {
  expect(validateStudioJsonSchema(STUDIO_COMPONENT_SCHEMAS.StudioPresetVersionRequest!, { name: " Pro " }, root)).toEqual([]);
  expect(refused(() => parseStudioPresetVersionRequest({ name: " Pro " }))).toBeUndefined();
});
