// Each field narrows the list; expired deliveries are hidden unless includeExpired; availableOnly
// keeps queued and claimed deliveries whose availableAt has passed; status and statuses combine;
// participantId matches either end; limit keeps the last n in sequence order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./list.ts";

test("what each delivery filter field keeps", async () => {
  assert.deepEqual(await main(), {
    "no filter": "fix, progress, review, tonight",
    "includeExpired": "fix, progress, review, tonight, stale",
    "now 09:00": "fix, progress, review, tonight, stale",
    "availableOnly": "fix, progress, review",
    "status queued": "progress, review, tonight",
    "status + statuses": "fix, progress, review, tonight",
    "fromId lead": "fix, review, tonight",
    "toId worker": "fix, tonight",
    "participantId worker": "fix, progress, tonight",
    "claimedById worker": "fix",
    "intent status": "progress",
    "taskId t1": "fix, progress",
    "conversationId c2": "review",
    "threadId work-1": "fix, progress",
    "limit 2": "review, tonight"
  });
});
