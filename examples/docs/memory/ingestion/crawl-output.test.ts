import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./crawl-output.ts";

test("the crawl output lines the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "kept: /, /returns.html, /shipping.html",
    'skipped /internal/roadmap.html: robots.txt disallows it for "*"',
    "skipped /catalog.pdf: content type application/pdf is not HTML",
    "skipped https://social.example/acme: outside the declared crawl scope",
    "wrote 3 records; removed as template: Questions about an order? Call the sales desk on 800 555 0100, weekdays 9 to 5."
  ]);
});
