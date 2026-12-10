import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps the release-pinned forged-context source byte-identical", () => {
  const source = readFileSync(new URL("./forged-context.ts", import.meta.url));
  // Source blob hardened for v1.0.0 (VM timeout escape + null-proto settled + prepareStackTrace filter).
  expect(createHash("sha256").update(source).digest("hex"))
    .toBe("61f5044cd7e3a6dd0d3f1b3470474176c77e5d32eac318bbfdc2bed76040cc2d");
});
