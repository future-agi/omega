import { describe, expect, it } from "vitest";

import { explainMemoryRecall } from "./memory-explain.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery } from "./types.js";

const MODES: ReadonlyArray<readonly [string, MemoryQuery["retrieval"]]> = [
  ["keyword", { mode: "keyword" }],
  ["keyword with termSpecificity", { mode: "keyword", termSpecificity: true }],
  ["hybrid", { mode: "hybrid" }],
  ["hybrid with termSpecificity", { mode: "hybrid", termSpecificity: true }]
];

describe("memory.explain — a stem-only keyword match is counted at the rate the scorer paid it", () => {
  for (const [label, retrieval] of MODES) {
    it(`reconciles a stem-only match in ${label} mode`, async () => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "workspace", content: "the team deploys on friday", tags: [], importance: 0.5, workspaceId: "ws-1" });
      await store.put({ scope: "workspace", content: "unrelated lunch menu", tags: [], importance: 0.5, workspaceId: "ws-1" });

      const explanation = await explainMemoryRecall(store, { text: "deploy", scopes: ["workspace"], workspaceId: "ws-1", retrieval });

      expect(explanation.surfaced).toHaveLength(1);
      const surfaced = explanation.surfaced[0]!;
      expect(surfaced.unaccountedScore).toBe(0);
      expect(surfaced.arithmeticReconciled).toBe(true);
      expect(explanation.arithmeticReconciled).toBe(true);
      const keyword = surfaced.contributions.find((item) => item.signal === "keyword");
      expect(keyword?.raw).toBe(0.75);
    });
  }

  it("leaves the scores and the order the scorer produced unchanged", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "workspace", content: "the team deploys on friday", tags: [], importance: 0.5, workspaceId: "ws-1" });
    await store.put({ scope: "workspace", content: "we deploy on friday", tags: [], importance: 0.5, workspaceId: "ws-1" });
    const query = { text: "deploy", scopes: ["workspace" as const], workspaceId: "ws-1", retrieval: { mode: "keyword" as const } };
    const before = await store.search({ ...query, includeDiagnostics: false } as MemoryQuery);
    const after = await store.search({ ...query, includeDiagnostics: true } as MemoryQuery);
    expect(after.map((item) => [item.record.id, item.score])).toEqual(before.map((item) => [item.record.id, item.score]));
    expect(before[0]!.score).toBeGreaterThan(before[1]!.score);
  });
});
