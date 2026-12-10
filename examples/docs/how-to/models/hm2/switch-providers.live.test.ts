// Switch providers, live: the page's two commands, each on the vendor it names, with that vendor's
// key. Each bills the vendor's account, so each is skipped until its key is set.
//
//   OMEGA_DOCS_LIVE=1 ANTHROPIC_API_KEY=... GEMINI_API_KEY=... \
//     node --import tsx --test examples/docs/how-to/models/hm2/switch-providers.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";

for (const [model, key] of [["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"], ["google:gemini-3.5-flash", "GEMINI_API_KEY"]] as const) {
  test(`AGENT_MODEL=${model} runs the same file on that vendor, under the cap`, { skip: keySkip(key) }, () => {
    const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm2/switch-providers.ts"], { env: { AGENT_MODEL: model } });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^${model}: .*(sunny|24)`, "im"));
    const cost = Number(/cost: \$(\d+\.\d+)/.exec(run.stdout)?.[1]);
    assert.ok(cost > 0 && cost <= 0.05, `priced and under the cap: ${cost}`);
  });
}
