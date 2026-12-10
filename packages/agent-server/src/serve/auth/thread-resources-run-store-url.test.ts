// With a run store URL the interrupt rows are the shared Postgres ones and the local file holds none: the run an interrupt
// belongs to is its stored row's, read there first, never the run named by the id's prefix when a row exists.
import { describe, expect, it } from "vitest";
import type { StudioDevStore } from "@omega/studio";
import { interruptThreadOf } from "./thread-resources.js";

function urlStore(rows: Record<string, { runId: string }>, links: Record<string, string>) {
  return {
    runStoreExternal: true,
    // The local file's interrupt table is empty on a URL.
    sqlite: { prepare: () => ({ get: () => undefined }) },
    records: {
      interrupts: { get: async (id: string) => rows[id] },
      threads: { linkOf: async (runId: string) => (links[runId] === undefined ? undefined : { threadId: links[runId] }) }
    }
  } as unknown as StudioDevStore;
}

describe("interrupt ownership with a run store URL", () => {
  it("the shared row's run decides, not the run its id was built from", async () => {
    const store = urlStore({ "run-a:wait:k": { runId: "run-b" } }, { "run-a": "thread-a", "run-b": "thread-b" });
    expect(await interruptThreadOf(store, "run-a:wait:k")).toBe("thread-b");
  });

  it("an id with no stored row still falls back to its run, only when that run is known", async () => {
    const store = urlStore({}, { "run-a": "thread-a" });
    expect(await interruptThreadOf(store, "run-a:wait:k")).toBe("thread-a");
    expect(await interruptThreadOf(store, "run-z:wait:k")).toBeUndefined();
  });
});
