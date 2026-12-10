// The Studio known issues on the help page (site claims gate F, activation-002 approvals 6bd0b272): each approved text,
// byte-exact, as its own bullet under the neutral "## Studio" section just before "## Next steps". Texts are bound by
// sha256; the gate decides wording, this test only proves the page carries exactly the approved bytes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const page = readFileSync(join(root, "docs/public-docs/help/known-issues.md"), "utf8");
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const APPROVED = [
  ["KI-STUDIO-02", "932753827fc0fcb2513a219607cf95ba798b0a993bebd89bc4eb97f10c3a7d0e"],
  ["KI-STUDIO-03", "e8fe8be375bbc86016b13c5e41220b052ce5d5a720129fcfbd316a6b191dd1bb"], // text updated by lane omega-stuido/studio-stale-docs-r1: retention reclaims space; needs claims-gate approval
  ["KI-STUDIO-04", "fbd2b5b22f36547ee9a8823c83389f341a29be84a116e1d39ef6e46fb86077d5"],
  // KI-STUDIO-05 retired by lane omega-stuido/studio-stale-docs-r1: deleted runs take their policy rows with them; needs claims-gate approval
  ["KI-STUDIO-06", "99b9d7d194eed498092019308b520feee15c0df7494dbe2b339991e02adc9118"], // text superseded by OMSTRS1R2-KI-01 (site-claims-gate-omstrs1r2-retention-1102 activation-002-ki)
  ["KI-STUDIO-07", "da1bd3bc9344628cfa4268552cce639f6c962998bd8ab600ad07cb98b205988a"],
  ["KI-STUDIO-08", "bf9aedbc1937e3987f031c5d7071d019d885d8f14ae177ea68d865970d6452c3"],
  ["KI-STUDIO-12", "ed4348a5370eb0da9b42deabcc95710c4edf6e5d1af93e67062358013c4a003c"],
];

test("known issues: a Studio section just before Next steps holds each approved Studio known issue, byte-exact", () => {
  assert.equal((page.match(/^## Studio$/gm) ?? []).length, 1, "the page has exactly one Studio section");
  const start = page.indexOf("\n## Studio\n");
  const next = page.indexOf("\n## Next steps\n");
  assert.ok(start >= 0, "the page has a Studio section");
  assert.ok(next > start, "the Studio section comes just before Next steps");
  const section = page.slice(start, next);
  assert.equal((section.match(/^## /gm) ?? []).length, 1, "nothing else sits between Studio and Next steps");
  const bullets = section.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  assert.deepEqual(bullets.map(sha), APPROVED.map(([, hash]) => hash), "each bullet equals its approved text, in order");
});
