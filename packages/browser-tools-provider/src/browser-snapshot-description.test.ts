import { describe, expect, it } from "vitest";
import { ToolRegistry } from "@omega/core";
import { registerOmegaBrowserTools } from "./index.js";

describe("browser_snapshot description", () => {
  it("pins the approved text-field and link-URL projection wording", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const schemas = registry.schemas(["browser_snapshot"]);

    expect(schemas).toHaveLength(1);
    expect(schemas[0]!.description).toBe(
      "Capture the current page URL, title, visible text, structured controls/tables, and an AI accessibility snapshot with exact element refs that drops text-field values and keeps only the origin and path of link URLs. HTML and screenshot evidence are optional.",
    );
  });
});
