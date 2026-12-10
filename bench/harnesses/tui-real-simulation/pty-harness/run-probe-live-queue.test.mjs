import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const probePath = resolve(here, "run-probe.mjs");

test("live-queue drives the real Codex OAuth TUI with Tab and no scripted provider", () => {
  const source = readFileSync(probePath, "utf8");

  assert.match(source, /LIVE_MODES\s*=\s*new Set\(\["live-capability", "live-queue"/u);
  assert.match(source, /live-queue requires the Codex backend with verified OpenAI OAuth provenance/u);
  assert.match(source, /mode === "live-queue"\s*\? \[\.\.\.LIVE_QUEUE_ALLOWED_TOOLS\]/u);
  assert.match(source, /async function runLiveQueueProbe\(\)[\s\S]*buildLiveQueuePrompts\(liveIdentity\)/u);
  assert.match(source, /sendLine\(prompts\.queued, "\\t"\)/u);
  assert.match(source, /function submittedUserPromptStart[\s\S]*pastedInputReceiptMatches\(block, text\)/u);
  assert.match(source, /evaluateLiveQueue\(\{[\s\S]*actionArtifact/u);
  assert.match(source, /if \(mode === "live-queue"\) await runLiveQueueProbe\(\)/u);
  assert.doesNotMatch(source, /function liveQueueAnswer|LIVE_QUEUE_SCRIPTED_PROVIDER_RESULT/u);
});
