// MemoryRestCyclePressureOptions: a read-only report of how much a store needs a rest cycle and
// whether its schedule is due. The plan options pass through to the plan it builds.
import { createMemoryRestCyclePressureFromBundle } from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { bundle } = await duplicateStore();
  const now = "2026-09-25T02:00:00.000Z";
  const report = (options = {}) => {
    const pressure = createMemoryRestCyclePressureFromBundle(bundle, { now, ...options });
    return `${pressure.status}, due ${pressure.dueState.due} (${pressure.dueState.reason})`;
  };
  return {
    neverRun: report({ scheduleId: "nightly" }), // (1)
    ranRecently: report({ lastRunAt: "2026-09-25T00:00:00.000Z", intervalMs: 86_400_000 }), // (2)
    forced: report({ lastRunAt: "2026-09-25T00:00:00.000Z", force: true }),
    noDuplicates: report({
      lastRunAt: "2026-09-25T00:00:00.000Z",
      pruneDuplicateContent: false // (3)
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
