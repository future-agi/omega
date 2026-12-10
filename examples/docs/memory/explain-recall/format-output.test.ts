// Pins the formatted block the page shows: terms, provenance (or its absence) and the write chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./format-output.ts";

test("the formatted explanation names every term, the writer and the chain", async () => {
  assert.deepEqual(await main(), [
    "memory.explain omega-memory-explain/v1",
    'query: "refund manager" scopes=[workspace]',
    "store=2 admitted=2 surfaced=2",
    "arithmeticReconciled=true unattributed=1",
    "#1 mem_1 score=4.5 :: Refund approval needs a manager.",
    "    keyword: 2 x 1.6 = 3.2  (query tokens found in the record text or tags (stem-only matches count 0.75))",
    "    importance: 0.7 x 1 = 0.7  (the record's stored importance)",
    "    recency: 1 x 0.5 = 0.5  (how recently the record was updated (30-day ramp))",
    "    usageDecay: 0.4 x 0.25 = 0.1  (the usage-decay law's weight: retention class, idle time, citations, crowding (0 to 1))",
    "    = 4.5 accounted, 0 unaccounted, reconciled=true",
    "    provenance: source=conversation writer=support-bot session=chat-7 at=<time>",
    "    chain: record.put at <time> by (unattributed)",
    "#2 mem_2 score=2.9 :: Refund requests arrive by email.",
    "    keyword: 1 x 1.6 = 1.6  (query tokens found in the record text or tags (stem-only matches count 0.75))",
    "    importance: 0.7 x 1 = 0.7  (the record's stored importance)",
    "    recency: 1 x 0.5 = 0.5  (how recently the record was updated (30-day ramp))",
    "    usageDecay: 0.4 x 0.25 = 0.1  (the usage-decay law's weight: retention class, idle time, citations, crowding (0 to 1))",
    "    = 2.9 accounted, 0 unaccounted, reconciled=true",
    "    provenance: NONE — nothing attests who wrote this record",
    "    chain: record.put at <time> by ops",
    "withheld: (none)"
  ]);
});
