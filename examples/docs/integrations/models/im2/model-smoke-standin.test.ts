// `omega model smoke` against the local stand-in, for each vendor page that shows the command: the
// built CLI exits 0, its own challenge check passes, and the request reaches the vendor's path with
// the key as a bearer token.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, VENDORS, type Vendor } from "./model-smoke-standin.ts";

for (const vendor of Object.keys(VENDORS) as Vendor[]) {
  test(`omega model smoke passes against the ${vendor} stand-in`, { timeout: 60_000 }, async () => {
    const { status, lines, seen } = await main(vendor);
    assert.equal(status, 0);
    assert.equal(lines[0], "model provider smoke: passed");
    assert.ok(lines.includes("challenge: mpsc_<one-time id> passed"), lines.join("\n"));
    assert.ok(lines.includes(`model: ${VENDORS[vendor].model}`));
    assert.equal(seen.length, 1, "one model call");
    assert.equal(seen[0]!.path, `${VENDORS[vendor].basePath}/chat/completions`);
    assert.equal(seen[0]!.bearer, true);
  });
}
