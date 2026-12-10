import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./limits.ts";

test("maxDepth and maxPages bound the crawl; delayMs is passed to sleep before each request", async () => {
  assert.deepEqual(await main(), {
    seedsOnly: ["/"],
    oneLevel: ["/", "/billing", "/shipping"],
    capped: {
      kept: ["/", "/billing"],
      warning: "Crawl stopped at the 2-page cap with 4 link(s) still queued; the site has more."
    },
    waits: [500, 500, 500]
  });
});
