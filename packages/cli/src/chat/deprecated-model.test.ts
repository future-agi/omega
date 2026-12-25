// Models that models.dev marks as deprecated stay in every list; a person who picks one is told.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { foldModelsDevApi, isDeprecatedModel } from "../connect/models-dev.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { deprecatedModelNote } from "./deprecated-model.js";
import { modelRowNote } from "./tui/components/ModelPicker.js";
import { modelRowsForVendor } from "./tui/model-catalog.js";

const { defaultModel } = VENDOR_PROFILES.openai;
let home = "";
beforeEach(() => (home = mkdtempSync(path.join(tmpdir(), "omega-deprecated-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("a model that models.dev marks as deprecated", () => {
  it("is known from the bundled list and from a fresh one", () => {
    expect(isDeprecatedModel("openai", "gpt-4o")).toBe(true);
    expect(isDeprecatedModel("openai", defaultModel)).toBe(false);
    expect(isDeprecatedModel("no such vendor", "gpt-4o")).toBe(false);
    const { openai } = foldModelsDevApi({
      openai: {
        models: { "gpt-4o": { status: "deprecated" }, [defaultModel]: { status: "beta" } },
      },
    });
    expect(openai).toMatchObject({
      models: ["gpt-4o", defaultModel].sort(),
      deprecated: ["gpt-4o"],
    });
  });

  it("stays in the picker, with that word", () => {
    const rows = modelRowsForVendor(
      "openai",
      defaultModel,
      undefined,
      undefined,
      "apiKey",
      { OMEGA_HOME: home },
      false,
    );
    const row = rows.find(({ id }) => id === "gpt-4o");
    expect(row).toMatchObject({ isDeprecated: true });
    expect(modelRowNote(row!, false)).toBe("  deprecated");
    expect(rows.find(({ id }) => id === defaultModel)).not.toHaveProperty("isDeprecated");
  });

  it("is named with Omega's default, but not at a server of the person's own", () => {
    expect(deprecatedModelNote("openai", "gpt-4o", {})).toBe(
      `gpt-4o is marked as deprecated at models.dev, so OpenAI may end it. Omega's default there: /model ${defaultModel}`,
    );
    expect(deprecatedModelNote("openai", defaultModel, {})).toBeUndefined();
    expect(
      deprecatedModelNote("openai", "gpt-4o", { OPENAI_BASE_URL: "http://127.0.0.1:1/v1" }),
    ).toBeUndefined();
  });
});
