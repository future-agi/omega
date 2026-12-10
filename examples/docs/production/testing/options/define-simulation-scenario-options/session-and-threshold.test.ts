// What sessionId, passThreshold, judges and metadata do to a simulation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { echoModel, type JsonObject, type ModelProvider } from "@omega/core";
import { main } from "./session-and-threshold.ts";

test("one fixed session, a threshold that tolerates a non-required judge, metadata on every run", async () => {
  const echo = echoModel();
  const seen: (JsonObject | undefined)[] = [];
  const spy: ModelProvider = { ...echo, id: "echo", generate: (request) => (seen.push(request.metadata), echo.generate(request)) };
  const { strict, lenient } = await main(spy);

  assert.equal(strict.id, "refund-flow");
  assert.equal(strict.sessionId, "desk-7");
  assert.deepEqual(strict.turnResults.map((turn) => [turn.id, turn.output.sessionId]), [["turn-1", "desk-7"], ["turn-2", "desk-7"]]);

  // Turn 2 names the order but is not polite: 1 of 2 judges, a score of 0.5. The default threshold
  // of 1 fails it; 0.5 passes it, because the judge that failed is not required.
  assert.deepEqual(strict.turnResults.map((turn) => [turn.score, turn.passed]), [[1, true], [0.5, false]]);
  assert.equal(strict.passed, false);
  assert.deepEqual(lenient.turnResults.map((turn) => [turn.score, turn.passed]), [[1, true], [0.5, true]]);
  assert.equal(lenient.passed, true);

  // Scenario metadata, then turn metadata, on each turn's run, next to the scenario and turn ids.
  assert.deepEqual(seen.slice(0, 2).map((m) => [m?.simulationScenarioId, m?.simulationTurnId, m?.simulationTurnIndex, m?.channel, m?.step]), [
    ["refund-flow", "turn-1", 0, "chat", 1],
    ["refund-flow", "turn-2", 1, "chat", undefined]
  ]);
});
