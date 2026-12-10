// "Use the Omega Hub", live: the page's `omega hub run cafe-chat-page --live openai:gpt-4o-mini`
// (needs OPENAI_API_KEY; at most four model calls, billed to your account).
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/how-to/tools/hub/hub.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keySkip } from "../../../_shared/live-command.ts";
import { ENTRY, hub } from "./use-the-omega-hub.ts";

test("the entry runs live on OpenAI and never prints the key", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hub-live-"));
  try {
    const key = process.env.OPENAI_API_KEY ?? "";
    const run = hub(["run", ENTRY, "--live", "openai:gpt-4o-mini"], dir, { OPENAI_API_KEY: key });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /OPENAI_API_KEY {2}set/);
    assert.match(run.stdout, /Live run on openai:gpt-4o-mini, at most 4 model calls/);
    assert.ok(!run.stdout.includes(key) && !run.stderr.includes(key));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
