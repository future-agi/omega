// The credits note on the model chip: shown only for a model the server says takes the gateway leg.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CreditsNote } from "./ModelCreditsNote.js";
import type { StudioModelNeed } from "./model-access.js";

const NEED: StudioModelNeed = {
  entryId: "support", model: "gateway-model", ready: true, provider: null, alternatives: [], setupCommand: "",
  models: [
    { model: "gateway-model", provider: "futureagi", ready: true, leg: "gateway" },
    { model: "vendor-model", provider: "openai", ready: true, leg: "vendor" },
    { model: "silent-model", provider: "openai", ready: true }
  ]
};
const shown = (need: StudioModelNeed | undefined, model: string) => renderToStaticMarkup(<CreditsNote need={need} model={model} />);

describe("the model chip's credits note", () => {
  it("the model chip says Uses Future AGI credits only for a gateway model", () => {
    expect(shown(NEED, "gateway-model")).toContain("Uses Future AGI credits.");
    expect(shown(NEED, "vendor-model")).toBe("");
    expect(shown(NEED, "silent-model")).toBe("");
    expect(shown(NEED, "unlisted-model")).toBe("");
    expect(shown(undefined, "gateway-model")).toBe("");
  });
});
