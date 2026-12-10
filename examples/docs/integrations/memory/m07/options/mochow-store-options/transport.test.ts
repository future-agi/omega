// `mochow` builds the fetch client: every request goes to `baseUrl` with the data-plane bearer
// form, through `fetch` when one is given. `client` replaces the fetch client entirely; a store
// with neither refuses to open. A non-zero `code` in a 200 answer throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MochowMemoryStore } from "@omega/memory";
import { MOCHOW_URL, mochowDatabase } from "../../mochow-tables.ts";
import { withServed } from "../../wire.ts";
import { main } from "./transport.ts";

test("mochow options, a custom fetch, and a custom client", async () => {
  const database = mochowDatabase();
  const { result, calls } = await withServed(MOCHOW_URL, (method, path, body) => database.request(method, path, body), () =>
    main(MOCHOW_URL, "root", "docs-example-key")
  );
  assert.ok(result.fetched >= 3);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${MOCHOW_URL}/v1/`));
    assert.equal(call.headers.authorization, "Bearer account=root&api_key=docs-example-key");
  }
  assert.deepEqual(result.seen, ["POST /v1/table?desc", "POST /v1/table?desc", "POST /v1/row?select"]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored URL was never contacted");
  assert.match(result.refused, /supply either `client` \(a transport\) or `mochow`/);
});

test("a non-zero code in a 200 answer throws", async () => {
  const { result } = await withServed(MOCHOW_URL, () => ({ code: 53, msg: "Table Not Exist" }), () =>
    MochowMemoryStore.open({ mochow: { baseUrl: MOCHOW_URL, account: "root", apiKey: "k" }, database: "omega" }).then(
      () => "opened",
      (error: Error) => error.message
    )
  );
  assert.equal(result, "mochow POST /v1/table?desc -> code 53: Table Not Exist");
});
