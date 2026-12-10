import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LIVE_SOCIETY_ALLOWED_TOOLS } from "./live-probe-oracle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const probePath = resolve(here, "run-probe.mjs");
const source = readFileSync(probePath, "utf8");

test("live-society is wired as a non-scripted Codex OAuth mode", () => {
  assert.match(source, /LIVE_MODES\s*=\s*new Set\(\["live-capability"[\s\S]*"live-society"\]\)/u);
  assert.match(source, /mode === "live-society" \? "codex" : defaultLiveBackend/u);
  assert.match(source, /live-society requires the Codex backend with verified OpenAI OAuth provenance/u);
  assert.match(source, /async function runLiveSocietyProbe\(\)[\s\S]*buildLiveSocietyPrompt\(liveIdentity\)[\s\S]*recordLiveTurn\("live-society-status-delegation-merge"[\s\S]*evaluateLiveSociety\(/u);
  assert.match(source, /runLiveSocietyProbe\(\)[\s\S]*sendSetupCommand\("\/verbose verbose"\)[\s\S]*sendSetupCommand\("\/route direct"\)/u);
  assert.match(source, /if \(mode === "live-society"\) await runLiveSocietyProbe\(\)/u);

  const liveFunction = /async function runLiveSocietyProbe\(\) \{[\s\S]*?\n\}/u.exec(source)?.[0] ?? "";
  assert.doesNotMatch(liveFunction, /providerRequests|startProbeServer|societyResponse|scripted:\s*true/u);
  assert.match(source, /if \(!liveMode\) \{\s*server = await startProbeServer\(\)/u);
  assert.match(source, /function liveProviderProvenance\(\)[\s\S]*scripted:\s*false/u);
});

test("live-society keeps an exact society-only callable tool surface", () => {
  assert.deepEqual(LIVE_SOCIETY_ALLOWED_TOOLS, ["society_status", "delegate_to_society"]);
  assert.match(source, /mode === "live-society"\s*\? \[\.\.\.LIVE_SOCIETY_ALLOWED_TOOLS\]/u);
  assert.match(source, /allowedTools:\s*liveAllowedTools/u);
  assert.match(source, /actualTools[\s\S]*expectedTools = \[\.\.\.LIVE_SOCIETY_ALLOWED_TOOLS\]\.sort\(\)[\s\S]*exactTools/u);
});

test("live-society owns isolation and artifacts without forcing solo", () => {
  assert.match(source, /const workspace = liveMode\s*\? mkdtempSync/u);
  assert.match(source, /workspaceInitiallyEmpty = liveMode \? readdirSync\(workspace\)\.length === 0/u);
  assert.match(source, /liveSocietyBrainDir = mode === "live-society"[\s\S]*"society-brain"/u);
  assert.match(source, /soloForcedByHarness = liveMode && mode !== "live-society"/u);
  assert.match(source, /\.\.\.\(soloForcedByHarness \? \["--solo"\] : \[\]\)/u);
  assert.match(source, /modelIsolationEnvironment\(\{[\s\S]*allowedTools: liveAllowedTools,[\s\S]*browserOrigins: \[\],[\s\S]*sandboxEnv: \{\}/u);
  assert.match(source, /sharedBrainDir: liveSocietyBrainDir/u);
  for (const receiptCheck of [
    "commandIsolation !== \"docker\"",
    "network !== \"none\"",
    "inheritedHostEnvironment !== false",
    "extraReadRoots !== false",
    "mcpServers !== false",
    "solo !== false",
    "sharedBrain !== true",
    "sharedBrainDirectoryAuthorized !== true",
  ]) {
    assert.match(source, new RegExp(receiptCheck, "u"));
  }
  assert.match(source, /writeLiveOracleArtifacts\(\)[\s\S]*\.turns\.json[\s\S]*\.semantic-oracle\.json/u);
  assert.match(source, /artifacts:\s*\{[\s\S]*raw: outPath,[\s\S]*turns: oracleArtifacts\.turnsPath,[\s\S]*semanticOracle: oracleArtifacts\.semanticPath/u);
});
