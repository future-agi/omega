// StartServiceInput on the local provider: the service is reported running only after its HTTP
// port answered, it sees its env and the forwarded host variable, a live id cannot be reused, the
// retained log is cut to maxLogBytes and a read to maxBytes, and a port that never answers within
// readinessTimeoutMs fails with service_unreachable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./service.ts";

test("each field has its documented effect", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    'web: running on 127.0.0.1, GET /hello -> {"path":"/hello","greeting":"hi","token":"set"}',
    "web started again: duplicate_service",
    'logs: "listening\\n", truncated true',
    "silent: service_unreachable",
    "web stopped: exited (SIGTERM)"
  ]);
});
