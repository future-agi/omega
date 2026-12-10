// RuntimePressureOptions: recentWindow sets how many turns the failure rate is read over, so one
// failure after two good turns reads as a threat with a window of 1 and not with the default of 5;
// lowProgressThreshold sets which progressDelta counts as a win.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimePressure } from "@omega/core";
import { main, turn } from "./pressure.ts";

test("the window and the threshold change the read", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "default window:    challenge-broaden, challenge-broaden, challenge-broaden",
    "recentWindow 1:    challenge-broaden, challenge-broaden, threat-reframe",
    "win rate at 0.3:   1 by default, 0 with lowProgressThreshold 0.5"
  ]);
});

test("the same action failing again breaks the freeze", () => {
  const pressure = new RuntimePressure();
  const regimes = [turn(0, true, false, 0), turn(1, true, true, 0)].map((t) => pressure.observeTurn(t).policy.regime);
  assert.deepEqual(regimes, ["steady", "freeze-break"]);
});

test("the failure rate is measured over recentWindow turns", () => {
  const signals = (recentWindow: number) => {
    const pressure = new RuntimePressure({ recentWindow });
    return [turn(0, true, false, 0), turn(1, false, false, 0.6), turn(2, false, false, 0.6)].map((t) => pressure.observeTurn(t).signals.failureDensity).at(-1);
  };
  assert.equal(signals(5), 0.3333);
  assert.equal(signals(2), 0);
});
