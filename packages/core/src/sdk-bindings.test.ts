import { describe, expect, it } from "vitest";
import {
  createOmegaSdkBindingPlan,
  formatOmegaSdkBindingPlan,
  listOmegaSdkBindingLanguages,
  renderOmegaSdkBindingFiles
} from "./index.js";
import * as omegaCore from "./index.js";
import { OMEGA_PUBLISHED_CORE_PACKAGE } from "./published-names.js";

/** Names a third party holds on npm (the `@omega` scope) and on PyPI (`omega-agents`, import `omega_agents`). */
const HELD = /@omega\/|omega[-_]agents/;

describe("SDK binding codegen", () => {
  it("does not list or generate Python bindings by default", () => {
    expect(listOmegaSdkBindingLanguages().map(({ language }) => language)).toEqual([
      "typescript", "go", "java", "kotlin", "rust", "dotnet"
    ]);
    const plan = createOmegaSdkBindingPlan();
    expect(plan.languages.map(({ language }) => language)).not.toContain("python");
    expect(renderOmegaSdkBindingFiles(plan).some((file) => file.path.startsWith("python/"))).toBe(false);
  });

  it("does not export the removed PyPI constant from the @omega/core public entry point", () => {
    expect(Object.hasOwn(omegaCore, "OMEGA_PUBLISHED_PYPI_PACKAGE")).toBe(false);
  });

  it("rejects a Python binding request before rendering", () => {
    expect(() => createOmegaSdkBindingPlan({ languages: ["python" as never] }))
      .toThrow("Unsupported SDK binding language: python");
  });

  it("creates a schema-first binding plan for requested languages", () => {
    const plan = createOmegaSdkBindingPlan({
      languages: ["typescript", "go"],
      generatedAt: "2026-05-25T00:00:00.000Z"
    });

    expect(plan.schemaVersion).toBe("2026-05-25");
    expect(plan.languages.map((language) => language.language)).toEqual(["typescript", "go"]);
    expect(plan.artifacts.map((artifact) => artifact.kind)).toContain("agent_spec");
    expect(plan.artifacts.map((artifact) => artifact.kind)).toContain("agent_interaction_protocol");
    expect(plan.migrationGateIds).toContain("schema_parser");
    expect(plan.requiredConformanceFixtures).toContain("server-client.serialization");
    expect(formatOmegaSdkBindingPlan(plan)).toContain("Languages: typescript, go");
  });

  it("renders manifest plus language source files from one plan", () => {
    const plan = createOmegaSdkBindingPlan({
      languages: ["typescript", "rust"],
      generatedAt: "2026-05-25T00:00:00.000Z"
    });
    const files = renderOmegaSdkBindingFiles(plan);

    expect(files.map((file) => file.path)).toEqual([
      "omega-sdk-bindings.json",
      "typescript/src/omega-sdk-bindings.ts",
      "rust/src/omega_sdk_bindings.rs"
    ]);
    expect(files[0]?.content).toContain("\"schemaVersion\": \"2026-05-25\"");
    expect(files[1]?.content).toContain("export const OMEGA_SDK_BINDINGS");
    expect(files[2]?.content).toContain("OMEGA_SDK_BINDINGS_JSON");
  });

  it("hints the npm runtime without a Python binding target", () => {
    const plan = createOmegaSdkBindingPlan({ generatedAt: "2026-05-25T00:00:00.000Z" });
    const hints = Object.fromEntries(plan.languages.map((language) => [language.language, language.packageHint]));
    expect(hints.typescript).toBe(OMEGA_PUBLISHED_CORE_PACKAGE);
    expect(hints).not.toHaveProperty("python");
    expect(OMEGA_PUBLISHED_CORE_PACKAGE).not.toMatch(HELD);
    for (const file of renderOmegaSdkBindingFiles(plan)) {
      expect(file.path, file.path).not.toMatch(HELD);
      expect(file.content.match(HELD), file.path).toBeNull();
    }
  });

  it("rejects unsupported languages before codegen", () => {
    expect(() => createOmegaSdkBindingPlan({ languages: ["typescript", "swift" as never] })).toThrow("Unsupported SDK binding language");
  });
});
