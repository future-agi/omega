// What each SimulationScenarioRecordCreateInput and SimulationScenarioRecordFilter field does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryEvalRegistry, type SimulationScenario } from "@omega/core";
import { main } from "./scenarios.ts";

test("versions follow content; ids, tags and links are stored as given", async () => {
  const { v1, unchanged, v2, v3, eu, latest } = await main();
  assert.match(v1.id, /^simscenario_[0-9a-f]{16}$/);
  assert.deepEqual(
    [v1.scenarioId, v1.version, v1.name, v1.authorId, v1.tags, v1.metadata],
    ["charged-twice", 1, "Charged twice", "qa", ["billing", "smoke"], { persona: "frustrated-customer" }]
  );
  // The expectedOutputContains shorthand was expanded into a judge before the scenario was saved.
  assert.equal(v1.scenario.turns[0]?.judges?.[0]?.kind, "output.contains");
  assert.equal(unchanged, v1);
  assert.deepEqual([v2.version, v2.previousVersionId], [2, v1.id]);
  assert.deepEqual([v3.version, v3.fingerprint], [3, v2.fingerprint]);
  // scenarioId is normalized, starts again at 1, and keeps the previousVersionId it was given.
  assert.deepEqual([eu.scenarioId, eu.version, eu.previousVersionId], ["charged-twice-eu", 1, v2.id]);
  assert.equal(latest?.id, v3.id);
});

test("the filter keeps versions that match every set field", async () => {
  const { v1, v3, eu, smoke, billing, shorthand } = await main();
  assert.deepEqual(smoke.map((record) => record.id), [v1.id]);
  // Tagged billing: versions 1 and 2. Sorted by id then version, limit 1 keeps version 2.
  assert.equal(billing.length, 1);
  assert.equal(billing[0]?.version, 2);
  assert.notEqual(billing[0]?.id, v3.id);
  assert.deepEqual(shorthand.map((record) => record.id), [eu.id]);
});

test("an invalid scenario is refused before anything is saved", async () => {
  const registry = new InMemoryEvalRegistry();
  const noTurns = { id: "empty", turns: [] } as unknown as SimulationScenario;
  await assert.rejects(registry.saveSimulationScenario({ scenario: noTurns }), /SimulationScenario requires at least one turn\./);
  assert.deepEqual(await registry.listSimulationScenarios(), []);
});
