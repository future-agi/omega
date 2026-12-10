// Scale workers elastically, live. The first test runs the page's OpenAI command (needs
// OPENAI_API_KEY; it bills your account). The second runs the page's units, join and check with a
// real model writing each package's section, two at a time.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma2/elastic-workers.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, runElasticSociety, type ParallelUnit } from "@omega/core";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { CHANGES, check, join, units } from "./elastic-workers.ts";

test("the page's command on OpenAI writes every section", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/multi-agent/hma2/elastic-workers.ts"]);
  assert.equal(run.code, 0, run.stderr);
  // Every call refused prints "accepted=false" and still exits 0, so the line is the check.
  assert.match(run.stdout, /^accepted=true rounds=\d+ peak=\d+$/m);
});

const live = liveModel();

test("real workers write a section per package and the check passes", { skip: live.skip }, async () => {
  const sections = new Map<string, string>();
  const writeSection = async (unit: ParallelUnit) => liveText((await runAgent(
    { name: "Release-notes writer", instructions: "Write the release-notes section for the package: a '## <package>' line, then the changes as bullets.", model: live.id! },
    unit.subtask, { providers: [live.provider!], maxTurns: 1 }
  )).content);
  const result = await runElasticSociety({
    decomposeParallel: async () => units(sections),
    solveMember: writeSection,
    collaborate: async (results) => join(sections, results),
    verify: async () => check(sections),
    maxMembers: 8, maxConcurrent: 2, circuitBreakerRounds: 3, deadlineMs: Date.now() + 5 * 60_000
  });
  liveLog(`model: ${live.label}`);
  liveLog(`verified: ${String((result as { verified?: unknown }).verified ?? check(sections).passed)}`);
  for (const pkg of Object.keys(CHANGES)) liveLog((sections.get(pkg) ?? `(no ${pkg})`).split("\n")[0]!);
  assert.equal(check(sections).passed, true);
});
