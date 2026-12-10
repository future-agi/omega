import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, type MemoryEvent } from "@omega/memory";
import { arrayEventStore, main } from "./custom-store.ts";

test("a fresh log over the same store replays it with an intact chain and the same head", async () => {
  assert.deepEqual(await main(), {
    stored: 2,
    replayed: 2,
    chain: { ok: true, checkedEvents: 2 },
    sameHead: true
  });
});

test("the log calls close on the store, and a store's load report reaches loadReport() with the load verification", () => {
  let closed = 0;
  const rows: MemoryEvent[] = [];
  const store = { ...arrayEventStore(rows), close: () => void (closed += 1) };
  const log = createMemoryEventLog({ eventStore: store });
  log.close?.();
  log.close?.();
  assert.equal(closed, 1, "close is idempotent");
  const report = { filePath: "memory://rows", totalLines: 0, loadedEvents: 0, quarantined: [], truncatedTornTail: false };
  const reporting = createMemoryEventLog({ eventStore: { ...arrayEventStore(rows), load: () => ({ events: [], report }) } });
  // A store that returns a report is verified on load: the chain result is added to its report, and a store
  // without readAnchor has no anchor to check against.
  assert.deepEqual(reporting.loadReport(), {
    ...report,
    verified: true,
    verification: { ok: true, checkedEvents: 0 },
    anchor: "absent"
  });
  // The store must hand events back in seq order: out of order, verifyChain still sorts, but
  // loading a duplicate id is refused.
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const one = createMemoryEventLog().append({ kind: "observe", scope, producer: { id: "p", source: "user" }, content: { text: "a" } });
  assert.throws(() => createMemoryEventLog({ eventStore: arrayEventStore([one, one]) }), { code: "MEV_DUPLICATE_ID" });
});

test("the extending guide reproduces the type-checked MemoryEventStore declaration exactly", () => {
  const page = readFileSync(new URL("../../../../docs/memory/11-extending.md", import.meta.url), "utf8");
  const source = readFileSync(new URL("../../../../packages/memory/src/event-log/event-log.ts", import.meta.url), "utf8");
  const marker = "<!-- verified-by: examples/docs/memory/event-log/custom-store.test.ts -->";
  const parts = page.split(marker);
  assert.equal(parts.length, 2, "exactly one marker for the MemoryEventStore fence");
  const tail = parts[1];
  assert.ok(tail, "the marker has following content");
  const shown = /^\s*```ts\n([\s\S]*?)\n```/.exec(tail)?.[1];
  const declaration = /^export interface MemoryEventStore \{[\s\S]*?^\}/m.exec(source)?.[0];
  assert.ok(shown, "the marker is directly followed by the TypeScript fence");
  assert.ok(declaration, "the source still exports MemoryEventStore");
  assert.equal(shown, declaration);
});
