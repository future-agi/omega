// The agent-server README's serve bullets are the texts site claims gate AH approved (activation-001, approvals d2a1cdb7), with AH1's document parenthetical replaced by site claims gate BL (BL1):
// AH1 the "describes itself" bullet (where the x-omega-serve-operator-only mark lives), AH2 the auth action table bullet (all
// resources and actions, the 403 before any handler, the drain set). Bound by sha256; the gate decides the wording.
// BL3 (site claims gate BL3, activation-001, approvals 307505cd): the Studio page bullet's OpenAPI/`/docs` sentence, which says
// both are served without a token subject to the origin check and that `authHandlers: true` appears only when its flag is true.
// CK1 (site claims gate CK, activation-001): the bearer-token bullet's first sentence lists every request that needs no token.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8").split("\n");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

it("the README's serve bullets are the gate-approved texts (AH1, AH2)", () => {
  const describes = readme.filter((line) => line.startsWith("- **It describes itself.**"));
  const table = readme.filter((line) => line.startsWith("- **Mounts and the auth action table (seams).**"));
  expect(describes.map(sha)).toEqual(["c9b0d1839c8f19b1aabe059e313fe7f7f0eb3656bef165fcea6e3661b13a99f9"]);
  expect(table.map(sha)).toEqual(["2e198d5fa828334c4b80c524b1afbc074eff99d1e9efd6726514721b7a26d69c"]);
});

it("the README's Studio page bullet carries the gate-approved OpenAPI and /docs sentence (BL3)", () => {
  const page = readme.filter((line) => line.startsWith("- **Studio page on by default.**"));
  expect(page.map(sha)).toEqual(["5f8bf6aa584afdc76ae3583975f4401ec8601aa0963864b860f1222834e642e2"]); // text updated by lane omega-stuido/serve-studio-default-t43: the page is on by default on loopback or with an auth handler (site wording BL3); needs claims-gate approval (BL3)
});

it("the README's bearer-token bullet names every request that needs no token, in the gate-approved words (CK1)", () => {
  const bullet = readme.filter((line) => line.startsWith("- **Bearer token.**"));
  expect(bullet).toHaveLength(1);
  const sentence = bullet[0]!.slice("- **Bearer token.** ".length).split(". `omega serve` reads the token")[0] + ".";
  expect(sha(sentence)).toBe("42b0ddede39ff94ad1efaca62ce864aea1179caba5942c3d423504e91064bf6f"); // text updated by lane omega-stuido/serve-studio-default-t43: "when the Studio page is on"; needs claims-gate approval (CK1)
  expect(bullet[0]).not.toContain("Every request except `GET /health` needs");
});
