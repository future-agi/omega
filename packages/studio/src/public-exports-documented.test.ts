// The exports @omega/studio gained since the TSDoc coverage baseline (docs/api-surface/coverage-baseline.json) each carry
// a doc sentence where they are declared, so the reference extractor's undocumented count for the package goes down, not
// up. Both are re-exported from @omega/studio-protocol (src/index.ts), so their declarations live there.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DEV_PROTOCOL = new URL("../../studio-protocol/src/dev.ts", import.meta.url);

/** The doc comment text right above an exported declaration, or undefined when there is none. */
function docAbove(source: string, declaration: string): string | undefined {
  const at = source.indexOf(declaration);
  expect(at, declaration).toBeGreaterThanOrEqual(0);
  const before = source.slice(0, at).trimEnd();
  if (!before.endsWith("*/")) return undefined;
  const start = before.lastIndexOf("/**");
  if (start < 0) return undefined;
  return before.slice(start + 3, -2).replace(/^\s*\*\s?/gm, "").trim();
}

describe("@omega/studio public exports new since the coverage baseline", () => {
  it("STUDIO_RELOAD_MODES has a doc sentence", () => {
    const text = docAbove(readFileSync(DEV_PROTOCOL, "utf8"), "export const STUDIO_RELOAD_MODES");
    expect(text ?? "").toMatch(/^[A-Z`].*\.$/s);
  });

  it("StudioDevEvent has a doc sentence", () => {
    const text = docAbove(readFileSync(DEV_PROTOCOL, "utf8"), "export type StudioDevEvent =");
    expect(text ?? "").toMatch(/^[A-Z`].*\.$/s);
  });
});
