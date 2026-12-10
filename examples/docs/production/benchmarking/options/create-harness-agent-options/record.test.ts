// What browserOriginPolicy changes: the attempt's record, and nothing the agent can do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { standInModel } from "../stand-in-model.ts";
import { main } from "./record.ts";

test("the record says no-browser, unknown, or what you declared", async () => {
  const provider = standInModel([{ content: "Opened." }]);
  const [builtIn, injected, declared] = await main(provider);
  assert.deepEqual(builtIn, { known: true, value: { kind: "no-browser" } });
  assert.equal(injected?.known, false);
  assert.match((injected as { reason: string }).reason, /^the benchmark host injected tools through extraTools\/extraToolsFor \(browse\)/);
  assert.deepEqual(declared, { known: true, value: { kind: "allowlist", origins: ["https://docs.example.com"] } });
  // The same tools were offered in both injected runs: the option configured nothing.
  const offered = provider.requests.map((request) => (request.tools ?? []).map((t) => t.name).join(","));
  assert.equal(offered[1], offered[2]);
});
