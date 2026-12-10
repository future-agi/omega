// McpCatalogServer against a real Streamable HTTP server on 127.0.0.1: `trusted` changes the risk
// and approval of the registered read-only tool; `auth` adds no credential to the requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startNotesHttpServer } from "../../http-server.ts";
import { main as trusted } from "./trusted.ts";

test("trusted: true lowers the read-only tool to low risk; auth, hosted and tags change nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await startNotesHttpServer();
  try {
    const [untrustedMount, trustedMount] = await trusted(server.url);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "trusted=false: notes.add_note high, notes.list_notes high",
      "trusted=true: notes.add_note high, notes.list_notes low"
    ]);
    const approval = (mount: typeof trustedMount, name: string) =>
      mount!.tools.find((tool) => tool.name === name)?.annotations?.approval?.mode;
    assert.equal(approval(untrustedMount, "notes.list_notes"), "on-risk");
    assert.equal(approval(trustedMount, "notes.list_notes"), "never");
    assert.equal(approval(trustedMount, "notes.add_note"), "on-risk", "a destructive tool stays gated");
    // `auth: "api_key"` declares a requirement for a picker; with no authToken nothing is sent.
    assert.ok(server.requests.length > 0);
    assert.ok(server.requests.every((request) => request.headers.authorization === undefined));
    assert.deepEqual(trustedMount!.server.tags, ["notes", "internal"]);
    assert.equal(trustedMount!.server.hosted, true);
  } finally {
    await server.close();
  }
});
