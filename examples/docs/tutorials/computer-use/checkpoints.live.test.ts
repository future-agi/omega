// "Operate a desktop app with an agent", step 2 on a real vision model: Gemini 3.5 Flash on Vertex AI
// drives the real desktop container. A model does not succeed every time, so this runs the step a few
// times (OMEGA_COMPUTER_USE_LIVE_RUNS, default 2), prints each run, and fails only when none succeeds.
//
//   docker build -t omega-computer-use:local docker/computer-use
//   OMEGA_DOCS_LIVE=1 OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/abs/path/key.json OMEGA_COMPUTER_USE_DOCKER_LIVE=1 \
//     node --import tsx --test examples/docs/tutorials/computer-use/checkpoints.live.test.ts
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { test } from "node:test";
import { networkGuardInstalled } from "../../_shared/no-network.ts";
// @ts-expect-error: plain JavaScript on purpose (see its header), with no declaration file.
import { resolveSync } from "../../_shared/workspace-resolve.mjs";

// Run outside the snippet runner (it blocks the network), so resolve @future-agi/omega-computer-use-provider
// the way the runner does before the step files load.
if (!networkGuardInstalled()) nodeModule.registerHooks({ resolve: resolveSync });
const { computerUseImageExists } = await import("@future-agi/omega-computer-use-provider");
const { main: step2 } = await import("./02-operate-an-app.ts");
const { containerName } = await import("./checkpoint.ts");
const { providerFromCommandLine } = await import("./model.ts");

const asked = process.env.OMEGA_DOCS_LIVE === "1" && process.env.OMEGA_LIVE_VERTEX === "1" && process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";
const skip = !asked
  ? "set OMEGA_DOCS_LIVE=1, OMEGA_LIVE_VERTEX=1 and OMEGA_COMPUTER_USE_DOCKER_LIVE=1"
  : networkGuardInstalled()
    ? "the snippet runner blocks the network; run this file with node --import tsx --test"
    : !(await computerUseImageExists()) && "build omega-computer-use:local first";
const RUNS = Number(process.env.OMEGA_COMPUTER_USE_LIVE_RUNS ?? "2");

test("step 2 on Gemini 3.5 Flash: the note is saved in at least one run", { skip, timeout: 900_000 }, async () => {
  let saved = 0;
  for (let run = 1; run <= RUNS; run += 1) {
    console.log(`run ${run}:`);
    const { saved: note } = await step2(providerFromCommandLine(), containerName("live"));
    if (note === "Hello from Omega") saved += 1;
  }
  console.log(`saved in ${saved} of ${RUNS} runs`);
  assert.ok(saved > 0);
});
