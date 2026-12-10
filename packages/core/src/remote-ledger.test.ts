import { describe, expect, it } from "vitest";
import { createSelfImprovementLedger } from "./self-improvement-ledger.js";
import { ledgerHandlerToFetch, OmegaRemoteLedger } from "./remote-ledger.js";
import { createLedgerHttpHandler } from "./remote-handlers-single-tenant.testkit.js";

const token = "fleet-ledger-token";

function wired() {
  let t = 0;
  const central = createSelfImprovementLedger({ clock: () => `t-${t++}` });
  const fetchImpl = ledgerHandlerToFetch(createLedgerHttpHandler(central, { token }));
  const nodeA = new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch: fetchImpl, token });
  const nodeB = new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch: fetchImpl, token });
  return { central, nodeA, nodeB };
}

describe("OmegaRemoteLedger (one fleet-wide improvement awareness)", () => {
  it("node A records improvements; node B reads the shared summary + targets", async () => {
    const { nodeA, nodeB } = wired();
    await nodeA.record({ component: "tool", target: "matchGlob", change: "RSI-built", metric: "robustness", before: 0, after: 1 });
    await nodeA.record({ component: "harness", target: "tb-net-leak", change: "fix", metric: "completion", before: 0.6, after: 1 });
    const summary = await nodeB.summary();
    expect(summary.find((s) => s.component === "tool")?.improvements).toBe(1);
    const targets = await nodeB.improvementTargets({ limit: 5 });
    expect(Array.isArray(targets)).toBe(true);
  });

  it("fail-soft: unreachable server → empty/no-throw", async () => {
    const broken = new OmegaRemoteLedger({
      baseUrl: "http://ledger.local",
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    });
    await expect(broken.summary()).resolves.toEqual([]);
    await expect(broken.improvementTargets()).resolves.toEqual([]);
    await expect(broken.record({ component: "code", target: "x", change: "", metric: "m", before: 0, after: 1 })).resolves.toBeUndefined();
  });
});
