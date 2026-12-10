// The Studio README scopes its local-only capability descriptions once, before "## Projects", with the text site claims
// gate AL approved (AL3, activation-001, approvals 5565434c): under omega serve those operations are the operator's only (an
// app user is refused with 403 at the front server), with no hot reload and no deploy from inside a deployment. The wording was re-cut for that; pending site approval. Bound by sha256; the gate decides the wording.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("the README says once, before Projects, that omega serve gives the operator-only operations to the operator and refuses app users (AL3)", () => {
  const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8").split("\n");
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  const at = readme.findIndex((line) => sha(line) === "ffe9ded2f9069bf87b4eff288a0245de7f7de661c6d39b9f40c2192967b2c5d1");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(readme.filter((line) => sha(line) === "ffe9ded2f9069bf87b4eff288a0245de7f7de661c6d39b9f40c2192967b2c5d1")).toHaveLength(1);
  expect(readme.findIndex((line) => line === "## Projects")).toBe(at + 2);
});
