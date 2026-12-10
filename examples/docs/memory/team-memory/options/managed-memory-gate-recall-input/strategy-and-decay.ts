// strategy and decay: the two recall inputs that change how the admitted entries are ranked.
// strategy names the retrieval law applied to the query q; decay overrides the weights of the
// freshness-and-evidence score every entry is ranked by.
import {
  MemoryReadError,
  createManagedMemoryGate,
  createMemoryEventLog,
  createMemoryScopeRef
} from "@omega/memory";

const at = "2026-09-01T09:00:00.000Z";
const now = "2026-09-02T09:00:00.000Z";

export async function main() {
  const eventLog = createMemoryEventLog({ now: () => at }); // (1)
  const gate = createManagedMemoryGate({ eventLog });
  const scope = createMemoryScopeRef({ id: "org:acme/team:ops/agent:bot", scope: "agent" });
  gate.grant(scope, "bot", ["read", "write"]);
  gate.write({ principalId: "bot", scope, content: { text: "Deploys go out on Thursdays." } });
  gate.write({
    principalId: "bot",
    scope,
    kind: "lesson",
    content: { text: "How many deploys failed last month? Two, both on Fridays." }
  });

  const recall = (extra: object) => gate.recall({ principalId: "bot", scope, now, ...extra });
  const q = "how many deploys failed";
  const auto = await recall({ q }); // (2)
  const pinned = await recall({ q, strategy: "entity" }); // (3)
  const off = await recall({ q, strategy: "off" }); // (4)

  const order = (pack: typeof auto) => pack.items.map((item) => item.content);
  const byDefault = await recall({});
  const evidenceWeights = { observed: 0.3, unverified: 1 };
  const reweighted = await recall({ decay: { evidenceWeights } }); // (5)
  let invalid = "accepted";
  try {
    await recall({ decay: { evidenceWeights: { observed: 2 } } }); // (6)
  } catch (error) {
    if (!(error instanceof MemoryReadError)) throw error;
    invalid = error.code;
  }

  return {
    auto: auto.strategy,
    pinned: pinned.strategy,
    offHasStrategy: "strategy" in off,
    byDefault: order(byDefault),
    reweighted: order(reweighted),
    invalid
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
