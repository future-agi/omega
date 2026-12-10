// The write input, the read query and the recall query side by side: what a claim is, which
// entries a read shows, and how a recall packs the same entries under a token budget.
import {
  ManagedMemoryError,
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree
} from "@omega/memory";

export async function main() {
  const service = createManagedMemoryService({
    eventLog: createMemoryEventLog(),
    tree: createMemoryScopeTree(),
    superAdminIds: ["admin@acme"]
  });
  const team = "org:acme/team:ops";
  service.addNode("admin@acme", { path: "org:acme" });
  service.addNode("admin@acme", { path: team });
  service.addNode("admin@acme", { path: `${team}/agent:bot` });
  service.grant("admin@acme", team, "lee", ["read", "write"], { inherited: true });

  const at = "2026-09-01T09:00:00.000Z";
  service.write({ id: "lee" }, team, {
    kind: "observe", // (1)
    content: { text: "The pager rota changes on Mondays." },
    tags: ["rota"],
    recordedAt: at
  });
  service.write({ id: "lee" }, team, {
    kind: "claim", // (2)
    content: { text: "The staging database is being retired in October." },
    recordedAt: at
  });
  service.write({ id: "lee" }, `${team}/agent:bot`, {
    kind: "lesson",
    content: { text: "Ask for the change ticket before restarting a service." },
    recordedAt: at
  });

  const texts = (entries: readonly { text?: string }[]) => entries.map((entry) => entry.text);
  const reads = {
    default: texts(service.read("lee", { node: team }).entries), // (3)
    withClaims: texts(service.read("lee", { node: team, includeUnverified: true }).entries),
    nodeOnly: texts(service.read("lee", { node: team, recursive: false }).entries)
  };

  const now = "2026-09-02T09:00:00.000Z";
  const packed = service.recall("lee", { node: team, now }); // (4)
  const tight = service.recall("lee", { node: team, now, tokenBudget: 60 });
  const later = "2026-12-01T09:00:00.000Z";
  const floored = service.recall("lee", { node: team, now: later, staleScoreFloor: 0.1 });
  const reasons = (pack: typeof packed) => pack.dropped.map((drop) => drop.reason);
  const recalls = {
    default: packed.items.map((item) => item.content),
    tightBudget: { items: tight.items.length, dropped: reasons(tight) },
    staleFloor: { items: floored.items.length, dropped: reasons(floored) },
    noClaims: service.recall("lee", { node: team, now, includeUnverified: false }).items.length
  };

  let consolidate = "allowed";
  try {
    const summary = { kind: "consolidate", content: { text: "Summary." } } as const;
    service.write({ id: "lee" }, team, summary); // (5)
  } catch (error) {
    if (!(error instanceof ManagedMemoryError)) throw error;
    consolidate = error.code;
  }
  return { reads, recalls, consolidate };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
