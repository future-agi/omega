import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLiveContinue, findVisibleResumeMarker } from "./continue-probe-oracle.mjs";

const token = "continue-fixture";

function provider() {
  return {
    scripted: false,
    backend: "codex",
    model: "gpt-5.5",
    auth: { verified: true, vendor: "openai", mode: "oauth", valuesPrinted: false },
  };
}

function lifecycle(overrides = {}) {
  return {
    distinctProcesses: true,
    distinctWorkspaces: true,
    workspacesInitiallyEmpty: true,
    privateSessionStoreOutsideWorkspaces: true,
    automaticMemoryDisabled: true,
    separateMemoryStores: true,
    resumedMemoryStoreInitiallyEmpty: true,
    firstPromptSubmitted: true,
    firstSettled: true,
    tokenOmittedFromFirstPrompt: true,
    sessionStoreWritten: true,
    continueFlagUsed: true,
    resumeMarkerVisible: true,
    resumeMarkerText: "↺ resumed 1 turn",
    secondPromptSubmitted: true,
    secondSettled: true,
    tokenOmittedFromSecondPrompt: true,
    ...overrides,
  };
}

function turns(secondAnswer = `${token} LIVE_CONTINUE_COMPLETE`) {
  return [
    {
      finalAnswer: `Captured ${token}. LIVE_CONTINUE_SOURCE_COMPLETE`,
      tools: {
        completedCards: [{ headline: "✓ Shell · node -e", text: `stdout: OMEGA_CONTINUE_TOKEN ${token}` }],
      },
    },
    { finalAnswer: secondAnswer, tools: { completedCards: [] } },
  ];
}

test("live continue accepts transcript restoration with memory disabled and no second-process tools", () => {
  const oracle = evaluateLiveContinue({ token, turns: turns(), provider: provider(), lifecycle: lifecycle() });
  assert.equal(oracle.pass, true, JSON.stringify(oracle, null, 2));
  assert.equal(oracle.promptTextScannedForExpectedToken, false);
  assert.equal(oracle.eventOrder.pass, true);
});

test("resume marker parser accepts the exact visible TUI grammar", () => {
  const marker = findVisibleResumeMarker(
    "  ↺ resumed session continue-source-abc123 · 1 turn restored · continuing with full context (durable run-1).",
  );
  assert.equal(marker, "↺ resumed session continue-source-abc123 · 1 turn restored");
});

test("live continue rejects token leakage through memory or a second-process tool", () => {
  const contaminatedTurns = turns();
  contaminatedTurns[1].tools.completedCards.push({ headline: "✓ Recall", text: token });
  const oracle = evaluateLiveContinue({
    token,
    turns: contaminatedTurns,
    provider: provider(),
    lifecycle: lifecycle({ resumedMemoryStoreInitiallyEmpty: false }),
  });
  assert.equal(oracle.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "separate_empty_resume_memory")?.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "no_second_process_tools")?.pass, false);
});

test("live continue rejects prose without the visible resume marker", () => {
  const oracle = evaluateLiveContinue({
    token,
    turns: turns(),
    provider: provider(),
    lifecycle: lifecycle({ resumeMarkerVisible: false, resumeMarkerText: "" }),
  });
  assert.equal(oracle.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "resume_marker_visible")?.pass, false);
});
