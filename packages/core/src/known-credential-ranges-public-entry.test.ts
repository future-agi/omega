import * as core from "@omega/core";
import { expect, it } from "vitest";

it("keeps the credential range matcher and its private dependencies off the public entry", () => {
  for (const name of ["knownCredentialValueRanges", "collectKnownSecretValues", "compiledSpellings", "collectSpellingStarts", "collectPercentSpellingStarts"]) {
    expect(Object.hasOwn(core, name), name).toBe(false);
  }
});
