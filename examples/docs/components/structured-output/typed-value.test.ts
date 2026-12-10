// runJson<T>: the checked value comes back typed as T; the schema, not T, is what is checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./typed-value.ts";
import { TICKET_REPLIES } from "./replies.ts";

test("runJson<Ticket> returns the checked reply as a Ticket", async () => {
  const { result } = await withReplay({ exchanges: TICKET_REPLIES }, main);
  // Compile-time check: these assignments fail the type-check if `ticket` is not a Ticket.
  const category: "billing" | "bug" | "other" = result.ticket.category;
  const priority: 1 | 2 | 3 = result.ticket.priority;
  assert.equal(category, "billing");
  assert.equal(priority, 2);
  assert.deepEqual(result.ticket, { category: "billing", priority: 2, summary: "Charged twice for order A-1042." });
  assert.equal(result.urgent, false);
});
