import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const probePath = resolve(here, "run-probe.mjs");

test("live-capability is wired as a real Codex OAuth probe without a scripted response", () => {
  const source = readFileSync(probePath, "utf8");

  assert.match(source, /LIVE_MODES\s*=\s*new Set\(\["live-capability"/u);
  assert.match(source, /mode === "live-capability" \|\| mode === "live-queue" \|\| mode === "live-forge" \? "codex" : "anthropic"/u);
  assert.match(source, /live-capability requires the Codex backend with verified OpenAI OAuth provenance/u);
  assert.match(source, /async function runLiveCapabilityProbe\(\)[\s\S]*buildLiveCapabilityPrompt\(liveIdentity\)[\s\S]*evaluateLiveCapability\(/u);
  assert.match(source, /if \(mode === "live-capability"\) await runLiveCapabilityProbe\(\)/u);
  assert.doesNotMatch(source, /function liveCapabilityAnswer|CAPABILITY_LIVE_PROVIDER_RESULT/u);
});
