// Connect GitHub over Streamable HTTP: the `github-remote` catalog entry, against a stand-in for
// GitHub's endpoint on 127.0.0.1. Every request the client aims at api.githubcopilot.com is
// answered by the local server, which checks the bearer token.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { getCatalogServer } from "@omega/core";
import { GITHUB_TOOLS } from "./github-stand-in.ts";
import { main } from "./github-remote.ts";
import { startNotesHttpServer, type NotesHttpServer } from "./http-server.ts";

const TOKEN = "github_pat_11EXAMPLE0123456789";

/** Route the client's requests to `server`, keeping the URLs it aimed them at. */
function routeTo(t: TestContext, server: NotesHttpServer): string[] {
  const aimedAt: string[] = [];
  const guarded = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    aimedAt.push(input instanceof Request ? input.url : String(input));
    return guarded(server.url, init);
  });
  return aimedAt;
}

test("github-remote sends the token as a bearer token and registers GitHub's tools under github.", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = await startNotesHttpServer({ tools: GITHUB_TOOLS, requireToken: TOKEN });
  try {
    const aimedAt = routeTo(t, server);
    const { github, registry } = await main(TOKEN);

    // Every request went to GitHub's endpoint from the catalog entry, with the token as a bearer token.
    assert.equal(getCatalogServer("github-remote")!.url, "https://api.githubcopilot.com/mcp/");
    assert.deepEqual([...new Set(aimedAt)], ["https://api.githubcopilot.com/mcp/"]);
    assert.ok(server.requests.length >= 3);
    for (const request of server.requests) {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(request.headers["x-mcp-readonly"], "true");
    }

    assert.equal(github.fromCatalog, true);
    assert.equal(github.namespace, "github.");
    assert.deepEqual(github.toolNames, ["github.get_me", "github.search_repositories", "github.list_issues"]);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "registered: github.get_me, github.search_repositories, github.list_issues"
    ]);
    // The catalog entry is untrusted: GitHub's read-only hints do not lower the risk.
    assert.equal(registry.get("github.get_me")!.annotations!.risk, "high");

    // A call through the registry reaches the server, with the token, under GitHub's own tool name.
    const me = await registry.execute("github.get_me", {}, {} as never);
    assert.equal(me.ok, true);
    assert.equal(server.requests.at(-1)!.body.method, "tools/call");
    assert.equal(server.requests.at(-1)!.body.params!.name, "get_me");
    assert.match(JSON.stringify(me.content), /octo-dev/);
  } finally {
    await server.close();
  }
});

test("a token GitHub refuses fails the connection with status 401", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startNotesHttpServer({ tools: GITHUB_TOOLS, requireToken: TOKEN });
  try {
    routeTo(t, server);
    await assert.rejects(main("github_pat_wrong"), /MCP HTTP request failed with status 401/);
    assert.equal(server.requests[0]!.headers.authorization, "Bearer github_pat_wrong");
  } finally {
    await server.close();
  }
});
