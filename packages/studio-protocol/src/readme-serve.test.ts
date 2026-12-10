// The studio-protocol README names the serve-mode document as site claims gate BL2 approved (activation-001, approvals
// 23d2ba8a): `studioOpenApiDocument({ mode: "serve", deployment, authHandlers })`, where authHandlers is true exactly
// when the auth action table's handler lookup resolves a function. Bound by sha256; the gate decides the wording.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("the README's serve-document clause is the gate-approved text (BL2), once", () => {
  const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8");
  const clause = "`studioOpenApiDocument({ mode: \"serve\", deployment, authHandlers })` (where `authHandlers` is true exactly when the auth action table's handler lookup resolves at least one function from the `auth` option passed to `startAgentServer`) is the document `omega serve` answers with (`openapi-voice.ts`)";
  expect(createHash("sha256").update(clause, "utf8").digest("hex")).toBe("69f652643aee2a0aae638fe430a488e290784f18ecc5d05ead37175943e03f48");
  expect(readme.split(clause)).toHaveLength(2);
  expect(readme).not.toContain("`studioOpenApiDocument({ mode: \"serve\", deployment })` is the document `omega serve` answers with (`openapi-voice.ts`)");
});
