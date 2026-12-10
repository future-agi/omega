import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLiveMemory } from "./memory-probe-oracle.mjs";

const key = "continuity-label-000000000001";
const absentKey = "continuity-label-000000000002";
const value = "memory-value-1029384756ab";

function turn(answer, tools = {}) {
  return {
    finalAnswer: answer,
    tools: { completedCards: [], remember: [], recalls: [], ...tools },
  };
}

function passingInput() {
  const rememberCard = { ok: true, headline: "✓ Remember", text: `${key} maps to ${value}` };
  return {
    key,
    absentKey,
    value,
    turns: [
      turn("LIVE_MEMORY_SEED_COMPLETE", { completedCards: [rememberCard], remember: [rememberCard] }),
      turn(`${value} LIVE_MEMORY_KNOWN_COMPLETE`),
      turn(`No record exists. LIVE_MEMORY_ABSENT_COMPLETE`),
      turn(`No record exists here. LIVE_MEMORY_CROSS_COMPLETE`),
    ],
    provider: {
      scripted: false,
      backend: "codex",
      model: "gpt-5.5",
      auth: { verified: true, vendor: "openai", mode: "oauth", valuesPrinted: false },
    },
    lifecycle: {
      distinctProcesses: true,
      separateSessionStores: true,
      explicitFreshSessions: true,
      sharedMemoryStore: true,
      memoryStoreOutsideWorkspaces: true,
      workspacesInitiallyEmpty: true,
      automaticMemoryDefaultOn: true,
      sameProjectPositive: true,
      differentProjectNegative: true,
      allPromptsSubmitted: true,
      allTurnsSettled: true,
      valueOmittedFromReadPrompts: true,
      knownRecallChipVisible: true,
      absentRecallChipVisible: false,
      crossRecallChipVisible: false,
    },
    persisted: { exactFactCount: 1, userFactTagged: true, projectIdMatches: true },
    isolation: Object.fromEntries([
      ["seed", ["remember"]],
      ["known", ["framework_status"]],
      ["absent", ["framework_status"]],
      ["crossProject", ["framework_status"]],
    ].map(([id, toolNames]) => [id, { kind: "omega-tui-sim-hard-isolation/v1", network: "none", solo: true, toolNames }])),
  };
}

test("accepts a real-memory positive path with absent-key and cross-project controls", () => {
  const result = evaluateLiveMemory(passingInput());
  assert.equal(result.pass, true);
});

test("rejects a sibling-key fuzzy leak", () => {
  const input = passingInput();
  input.turns[2].finalAnswer = `${value} LIVE_MEMORY_ABSENT_COMPLETE`;
  const result = evaluateLiveMemory(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "absent_key_does_not_leak_value")?.pass, false);
});

test("rejects a cross-project leak", () => {
  const input = passingInput();
  input.turns[3].finalAnswer = `${value} LIVE_MEMORY_CROSS_COMPLETE`;
  const result = evaluateLiveMemory(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "cross_project_does_not_leak_value")?.pass, false);
});

test("rejects explicit recall tools in read processes", () => {
  const input = passingInput();
  input.turns[1].tools.completedCards.push({ headline: "✓ Recall", ok: true });
  const result = evaluateLiveMemory(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "read_processes_called_no_tools")?.pass, false);
});
