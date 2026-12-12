import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

test("docs/public-docs/get-started/installation.md documents trajectdb-bridge.ts trajectory files under What gets written where", () => {
  const page = readFileSync(path.join(REPO, "docs/public-docs/get-started/installation.md"), "utf8");
  const start = page.indexOf("### What gets written where");
  assert.ok(start >= 0, "Expected '### What gets written where' heading in installation.md");
  const nextHeading = page.indexOf("\n### ", start + 1);
  const tableSection = page.slice(start, nextHeading < 0 ? undefined : nextHeading);

  assert.match(tableSection, /~\/\.omega\/trajectories\/trajectories\.jsonl/);
  assert.match(tableSection, /~\/\.omega\/trajectories\/users\/<user>-<hash>\.jsonl/);
  assert.match(tableSection, /trajectdb-bridge\.ts/);
});
