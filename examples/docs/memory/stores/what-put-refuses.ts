// What put() refuses, with the exact messages. The store validates a record before it changes
// anything, so a refused write stores nothing.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const valid = { scope: "global" as const, content: "x", tags: [], importance: 0.5 };
  const attempts: [string, () => Promise<unknown>][] = [
    ["no importance", () => store.put({ ...valid, importance: undefined } as never)],
    ["NaN importance", () => store.put({ ...valid, importance: NaN })],
    ["no tags", () => store.put({ ...valid, tags: undefined } as never)],
    ["workspace, no id", () => store.put({ ...valid, scope: "workspace" })],
    ["user, no owner", () => store.put({ ...valid, scope: "user" })],
    ["bigint metadata", () => store.put({ ...valid, metadata: { n: 1n } as never })]
  ];
  for (const [label, attempt] of attempts) {
    try {
      await attempt();
      console.log(`${label}: stored`);
    } catch (error) {
      const defects = /would reject \((.*)\)\. A record/.exec((error as Error).message)?.[1]; // (1)
      console.log(`${label}: ${defects}`);
    }
  }
  console.log(`records stored: ${(await store.list()).length}`);
}

if (process.argv[1] === import.meta.filename) await main();
