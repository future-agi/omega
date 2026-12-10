// EvalSuiteRecordCreateInput and EvalSuiteRecordFilter: how saving a suite makes versions, and how
// saved versions are listed. Nothing here runs a model.
import { InMemoryEvalRegistry, evalSuite } from "@omega/core";

const shipped = { id: "shipped", input: "Where is A-100?", expectedOutputContains: "shipped" };
const processing = { id: "open", input: "Where is B-200?", expectedOutputContains: "processing" };

export async function main() {
  const registry = new InMemoryEvalRegistry();
  const first = evalSuite({ name: "Order desk", cases: [shipped] });
  const second = evalSuite({ name: "Order desk", cases: [shipped, processing] });

  const v1 = await registry.saveSuite({
    suite: first,
    authorId: "qa", // (1)
    tags: ["orders", "smoke", "orders"],
    metadata: { owner: "support" }
  });
  const unchanged = await registry.saveSuite({ suite: first }); // (2)
  const v2 = await registry.saveSuite({ suite: second, tags: ["orders"] }); // (3)
  const v3 = await registry.saveSuite({ suite: second, forceNewVersion: true }); // (4)
  const eu = await registry.saveSuite({ suite: second, suiteId: "Order Desk / EU" }); // (5)
  const branch = await registry.saveSuite({
    suite: first,
    suiteId: "order-desk-eu",
    previousVersionId: v1.id // (6)
  });

  return {
    v1, unchanged, v2, v3, eu, branch,
    latest: await registry.latestSuite("order-desk"),
    smoke: await registry.listSuites({ tag: "smoke" }), // (7)
    lastTwo: await registry.listSuites({ suiteId: "order-desk", limit: 2 }),
    everyTag: await registry.listSuites({ tags: ["orders", "smoke"] })
  };
}
