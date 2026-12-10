// The API document says how long `omega dev`'s key lives, as omega dev keeps it (OD-1 (b), packages/cli/src/dev/dev-key.ts):
// one key per project in .omega/studio.key, kept across restarts, replaced by `omega dev --new-key`. Never "a new token on
// every start", which a reader would take to mean an old link stops working after any restart (J05.L6 as amended 10-31).
import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./openapi.js";

describe("the Studio API document's key lifecycle", () => {
  const description = () => String((studioOpenApiDocument() as { info: { description: string } }).info.description);

  it("names the project key file, that it survives a restart, and --new-key as the way to replace it", () => {
    expect(description()).toContain("`.omega/studio.key`");
    expect(description()).toContain("`omega dev --new-key`");
    expect(description()).toMatch(/starts again/);
  });

  it("says a link keeps working across starts only on the same host and port with the token unchanged (gate AE)", () => {
    expect(description().replace(/\s+/g, " ")).toContain(
      "so a link carrying that token keeps working when it starts again on the same host and port with the token unchanged;"
    );
    expect(description()).not.toMatch(/bookmarked page/);
  });

  it("describes the bearer scheme as the project's kept token, not a per-start one (gate AQ)", () => {
    const schemes = (studioOpenApiDocument() as { components: { securitySchemes: { studioToken: { description: string } } } }).components.securitySchemes;
    expect(schemes.studioToken.description).toBe("This project's Studio token is kept in .omega/studio.key; the page link carries it in its #t= fragment.");
  });

  it("does not say omega dev mints a new token on every start or keeps it only in memory", () => {
    expect(description()).not.toMatch(/on every start/);
    expect(description()).not.toMatch(/keeps it in memory/);
    expect(description()).not.toMatch(/this start's token/);
  });
});
