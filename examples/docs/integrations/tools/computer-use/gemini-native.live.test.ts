// "Computer use": the Gemini-native example against Vertex AI and the real desktop.
//
//   docker build -t omega-computer-use:local docker/computer-use
//   OMEGA_DOCS_LIVE=1 OMEGA_COMPUTER_USE_DOCKER_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/integrations/tools/computer-use/gemini-native.live.test.ts
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { test } from "node:test";
import { networkGuardInstalled } from "../../../_shared/no-network.ts";
// @ts-expect-error: plain JavaScript on purpose (see its header), with no declaration file.
import { resolveSync } from "../../../_shared/workspace-resolve.mjs";

// Run outside the snippet runner (it blocks the network), so resolve @omega/computer-use-provider
// the way the runner does before the example loads.
if (!networkGuardInstalled()) nodeModule.registerHooks({ resolve: resolveSync });
const { computerUseImageExists } = await import("@omega/computer-use-provider");
const { main } = await import("./gemini-native.ts");

const asked = process.env.OMEGA_DOCS_LIVE === "1" && process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && Boolean(process.env.OMEGA_VERTEX_CREDS);
const skip = !asked
  ? "set OMEGA_DOCS_LIVE=1, OMEGA_COMPUTER_USE_DOCKER_LIVE=1 and OMEGA_VERTEX_CREDS"
  : networkGuardInstalled()
    ? "the snippet runner blocks the network; run this file with node --import tsx --test"
    : !(await computerUseImageExists()) && "build omega-computer-use:local first";

test("Gemini's computer-use tool writes the file through the terminal", { skip, timeout: 300_000 }, async () => {
  const prefix = process.env.OMEGA_COMPUTER_USE_CONTAINER_PREFIX ?? "omega-computer-use-docs";
  const { written } = await main(`${prefix}-gemini-${Date.now()}`);
  assert.equal(written.trim(), "hi");
});
