import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LIVE_FORGE_INITIAL_TOOLS, buildLiveForgeTask } from "./live-probe-oracle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const probePath = resolve(here, "run-probe.mjs");
const source = readFileSync(probePath, "utf8");

test("live-forge is wired as a non-scripted Codex OAuth mode with explicit opt-in", () => {
  assert.match(source, /LIVE_MODES\s*=\s*new Set\([^\n]*"live-forge"/u);
  assert.match(source, /live-forge requires the Codex backend with verified OpenAI OAuth provenance/u);
  assert.match(source, /live-forge requires explicit --forge-tools and keeps RSI disabled/u);
  assert.match(source, /async function runLiveForgeProbe\(\)[\s\S]*buildLiveForgePrompt\(liveForgeTask\)[\s\S]*recordLiveTurn\("live-forge-status-adoption-invocation"[\s\S]*evaluateLiveForge\(/u);
  assert.match(source, /runLiveForgeProbe\(\)[\s\S]*sendSetupCommand\("\/verbose verbose"\)[\s\S]*sendSetupCommand\("\/route direct"\)/u);
  assert.match(source, /if \(mode === "live-forge"\) await runLiveForgeProbe\(\)/u);

  const liveFunction = /async function runLiveForgeProbe\(\) \{[\s\S]*?\n\}/u.exec(source)?.[0] ?? "";
  assert.doesNotMatch(liveFunction, /providerRequests|startProbeServer|forgeResponse|scripted:\s*true|add_numbers/u);
  assert.match(source, /function liveProviderProvenance\(\)[\s\S]*scripted:\s*false/u);
});

test("live-forge begins with only the real forge controls and a randomized helper identity", () => {
  assert.deepEqual(LIVE_FORGE_INITIAL_TOOLS, ["framework_status", "forge_tool", "improve_tool"]);
  assert.match(source, /mode === "live-forge"\s*\? \[\.\.\.LIVE_FORGE_INITIAL_TOOLS\]/u);
  assert.match(source, /modelIsolationEnvironment\(\{[\s\S]*allowedTools: liveAllowedTools/u);

  const first = buildLiveForgeTask("a1b2c3d4e5f6a7b8");
  const second = buildLiveForgeTask("b8a7f6e5d4c3b2a1");
  assert.notEqual(first.toolName, second.toolName);
  assert.notEqual(first.outputProperty, second.outputProperty);
  assert.equal(first.toolName, first.capability);
  assert.notEqual(first.toolName, "add_numbers");
  assert.equal(first.expectedOutput, "PLOT-A1B2C::SEED 3D4E5");
});
