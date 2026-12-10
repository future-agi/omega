import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./scope.ts";
import { PAGES, siteFetch } from "./site.ts";

test("hosts default to the seeds'; include and exclude filter URLs, seeds included", async () => {
  assert.deepEqual(await main(), {
    byDefault: [
      "docs.acme.test/",
      "docs.acme.test/billing",
      "docs.acme.test/shipping",
      "docs.acme.test/billing/refunds"
    ],
    withBlog: [
      "docs.acme.test/",
      "docs.acme.test/billing",
      "docs.acme.test/shipping",
      "blog.acme.test/launch",
      "docs.acme.test/billing/refunds"
    ],
    billingOnly: ["docs.acme.test/", "docs.acme.test/billing"],
    seedOutside: ["docs.acme.test/: outside the declared crawl scope"]
  });
});

test("the in-memory site answers 404 for an unknown page and records each request", async () => {
  const requested: string[] = [];
  const fetch = siteFetch(requested);
  assert.equal((await fetch("https://docs.acme.test/missing")).status, 404);
  assert.equal((await fetch("https://docs.acme.test/")).body, PAGES["https://docs.acme.test/"]);
  assert.deepEqual(requested, ["https://docs.acme.test/missing", "https://docs.acme.test/"]);
});
