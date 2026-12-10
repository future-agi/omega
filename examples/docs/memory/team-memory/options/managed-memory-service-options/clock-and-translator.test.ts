// The service clock stamps nodes it adds and grants; the tree clock only direct additions; the
// translator id and version label the read view.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./clock-and-translator.ts";

test("now stamps admin operations; translator fields label views", async () => {
  assert.deepEqual(await main(), {
    nodeCreatedViaService: "2026-09-01T09:00:00.000Z",
    nodeCreatedDirectly: "2026-01-01T00:00:00.000Z",
    grantedAt: "2026-09-01T09:00:00.000Z",
    viewLabel: "acme-team-memory@v3"
  });
});
