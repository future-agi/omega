import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog } from "@omega/memory";
import { main } from "./reading.ts";

test("list, listScope with kinds and limit, and getEvent", async () => {
  assert.deepEqual(await main(), {
    all: ["a1", "b1", "a2", "a3", "redact"],
    ada: ["a1", "a2", "a3", "redact"],
    adaContent: ["a1", "a2", "a3"],
    adaLatestTwo: ["a2", "a3"],
    byId: "a1"
  });
});

test("a limit that is not a whole number >= 0 is refused", () => {
  const log = createMemoryEventLog();
  assert.throws(() => log.listScope?.("user:ada", { limit: -1 }), { code: "MEV_INVALID_SCOPE_LIST" });
  assert.deepEqual(log.listScope?.("user:ada", { limit: 0 }), []);
});
