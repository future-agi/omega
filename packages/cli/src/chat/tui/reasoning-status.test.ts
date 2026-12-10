import { describe, expect, it } from "vitest";
import { reasoningStatusPhrase } from "./reasoning-status.js";

describe("reasoningStatusPhrase", () => {
  it("prefers the LATEST bold header (the freshest step)", () => {
    const reasoning = "**Mapping the runtime** ... now **Auditing the server surface** and its routes";
    expect(reasoningStatusPhrase(reasoning)).toBe("Auditing the server surface");
  });

  it("falls back to the last non-empty line when there is no bold header", () => {
    expect(reasoningStatusPhrase("first thought\n\nnow checking the parser")).toBe("now checking the parser");
  });

  it("strips markdown noise and collapses whitespace", () => {
    expect(reasoningStatusPhrase("## **Reading   `config.ts`** now")).toBe("Reading config.ts");
  });

  it("caps long phrases with an ellipsis", () => {
    const long = "**" + "considering ".repeat(20).trim() + "**";
    const out = reasoningStatusPhrase(long, 20);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns empty string for empty / whitespace-only reasoning", () => {
    expect(reasoningStatusPhrase("")).toBe("");
    expect(reasoningStatusPhrase("   \n  ")).toBe("");
  });
});
