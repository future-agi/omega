import { describe, expect, it } from "vitest";
import { ownField } from "./own-fields.js";
import {
  createCustodyConformanceFake, runCustodyConformance,
  type CustodyConformanceDrivers, type CustodyFixtureConsumerPlan
} from "./testing.js";

// Explicit fixture policy inputs, matching INPUT-01; not a production policy.
const policy = Object.freeze({ maxSources: 32, maxValues: 256, maxValueBytes: 16 * 1024,
  maxTotalBytes: 64 * 1024, hostingEnvFloor: 8, registeredFloor: 16 });
const modes = [
  { id: "01", inputQualification: "envelope" },
  { id: "02", inputQualification: "subtrees" }
] as const;
const terminals = [
  ["01", "url"], ["02", "headers"], ["03", "coalescing"], ["04", "immutable"],
  ["05", "data-url"], ["06", "overlap"], ["07", "marker-residual"], ["08", "signed-mutation"]
] as const;
function needle(): string {
  const fragment = String.fromCharCode(126, 34, 47, 92, 37);
  return fragment.repeat(Math.ceil(policy.registeredFloor / fragment.length)).slice(0, policy.registeredFloor);
}
function field(value: unknown, key: PropertyKey): unknown {
  return typeof value === "object" && value !== null ? ownField(value, key) : undefined;
}

describe("C26-K1K2", () => {
  for (const mode of modes) {
    // Separate rows exercise every terminal even if an earlier row regresses.
    for (const [id, variant] of terminals) {
      it(`C26-K1K2-${mode.id}-TERM-${id}`, async () => {
        const kit = createCustodyConformanceFake({ policy, inputQualification: mode.inputQualification });
        const secret = needle();
        const scenario = `serialization:${variant}`;
        // Same terminal input shape and native fixture as the frozen runner.
        const plan: CustodyFixtureConsumerPlan = {
          value: { text: `before|${secret}|after`, keep: "fixture/v1" },
          protectedPaths: [["text"]], injectionOrdinal: 1, sinkProbes: [],
          native: kit.drivers.nativeResult("serialization", scenario)
        };
        const o = await kit.drivers.consumers.serialization(kit.port, scenario, secret, plan);
        expect(kit.port.refusal.isCustodyRefusal(o.error), "K1-06 terminal has a canonical custody refusal").toBe(true);
        expect(o.injectedRefusal === undefined && o.sourceReads.length > 0
          && o.events.some(event => event.kind === "stage" && event.channel === `serialize:${variant}`),
        "K1-06 terminal executes the actual serialization path without refusal injection").toBe(true);
        const refusalAt = o.events.findIndex(event => event.kind === "refusal");
        expect(refusalAt >= 0 && o.events[refusalAt]?.identity === o.error,
          "K1-06 terminal preserves refusal identity").toBe(true);
        expect(o.sinks.length === 0 && o.wireInputs.length === 0 && o.output === undefined
          && o.nativeOutput === undefined && o.batchResults.length === 0,
        "K1-06 terminal has no transport or result release").toBe(true);
        const forbidden = new Set(["attempt", "send", "publish", "persist", "cache-write", "fallback",
          "retry-predicate", "on-error", "on-fallback", "provider-health"]);
        expect(!o.events.some(event => ["publish", "persist", "cache-write"].includes(event.kind))
          && !o.events.slice(refusalAt + 1).some(event => forbidden.has(event.kind)),
        "K1-06 terminal performs no commit or post-refusal work").toBe(true);
      });
    }

    it(`C26-K1K2-${mode.id}-RUN-01`, async () => {
      const kit = createCustodyConformanceFake({ policy, inputQualification: mode.inputQualification });
      const serialization = kit.drivers.consumers.serialization;
      const positiveShapes: boolean[] = [];
      const drivers: CustodyConformanceDrivers = { ...kit.drivers, consumers: { ...kit.drivers.consumers,
        serialization: async (port, scenario, secret, plan) => {
          const o = await serialization(port, scenario, secret, plan);
          if (scenario === "serialization:raw") {
            if (mode.inputQualification === "envelope") {
              const q = o.qualifiedInputs[0]; const sink = o.sinks[0];
              positiveShapes.push(o.error === undefined && o.qualifiedInputs.length === 1 && o.sinks.length === 1
                && q !== undefined && sink !== undefined && field(q.value, "protocol") === "fixture/v1"
                && field(field(q.value, "payload"), "keep") === "fixture/v1" && sink.body === JSON.stringify(q.value)
                && q.inputs.some(input => input.sourcePath.length === 0 && input.qualifiedPath.length === 1
                  && input.qualifiedPath[0] === "payload" && input.encoding === "value")
                && o.wireInputs.some(input => input.sinkIndex === 0 && input.sourcePath.length === 0
                  && input.wirePath.length === 1 && input.wirePath[0] === "payload" && input.encoding === "json"));
            } else {
              positiveShapes.push(o.error === undefined && o.qualifiedInputs.length === 2 && o.sinks.length === 1
                && ["text", "keep"].every(key => o.qualifiedInputs.some(q => q.inputs.some(input =>
                  input.sourcePath.length === 1 && input.sourcePath[0] === key
                  && input.qualifiedPath.length === 1 && input.qualifiedPath[0] === "payload" && input.encoding === "value")))
                && o.wireInputs.some(input => input.sinkIndex === 0 && input.sourcePath.length === 0
                  && input.wirePath.length === 0 && input.encoding === "json"));
            }
          }
          // Observe only: never replace a verdict, receipt, input or wire body.
          return o;
        }
      } };
      const report = await runCustodyConformance(kit.port, drivers);
      expect(positiveShapes.length === 1 && positiveShapes[0] === true,
        "K1-06 positive qualification retains the selected non-default shape").toBe(true);
      expect(report.cases.some(row => row.id === "K1-06" && row.status === "PASS"),
        "K1-06 report case accepts all serialization controls").toBe(true);
      expect(report.status === "PASS" && report.unreachable === 0 && report.cases.every(row => row.status === "PASS"),
        "INPUT-01 public kit remains accepted by the unchanged full runner").toBe(true);
    });
  }
});
