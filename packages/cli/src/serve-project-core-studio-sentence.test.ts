// `omega serve` turns Studio's project-core refusal into SERVE_PROJECT_CORE_MISMATCH by matching Studio's exact sentence
// (serve-project-core.ts STUDIO_PROJECT_CORE_REFUSAL). This reads Studio's source: the sentence must be the one
// module-scope.ts throws, so a rewording there fails here instead of turning the CLI refusal off.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STUDIO_PROJECT_CORE_REFUSAL } from "./serve-project-core.js";

const MODULE_SCOPE = fileURLToPath(new URL("../../studio/src/module-scope.ts", import.meta.url));

describe("the project-core refusal sentence", () => {
  it("is the sentence Studio's module scope throws for a project's own core", () => {
    const source = readFileSync(MODULE_SCOPE, "utf8");
    expect(source).toContain(`throw new ModuleScopeError(${JSON.stringify(STUDIO_PROJECT_CORE_REFUSAL)})`);
  });
});
