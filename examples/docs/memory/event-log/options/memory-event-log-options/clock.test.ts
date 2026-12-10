import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";
import { main } from "./clock.ts";

test("now stamps recordedAt; an explicit recordedAt wins", async () => {
  assert.deepEqual(await main(), {
    stamped: "2026-09-25T09:00:00.000Z",
    backdated: "2026-01-01T00:00:00.000Z"
  });
});

test("with a fixed clock and fixed ids, two logs produce identical hashes", () => {
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const build = () => {
    const log = createMemoryEventLog({ now: () => "2026-09-25T09:00:00.000Z" });
    return log.append({ id: "mev_1", kind: "observe", scope, producer: { id: "p", source: "user" }, content: { text: "a" } });
  };
  assert.equal(build().eventHash, build().eventHash);
});
