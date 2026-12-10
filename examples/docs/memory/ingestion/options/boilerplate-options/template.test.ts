import assert from "node:assert/strict";
import { test } from "node:test";
import { detectBoilerplate } from "@omega/memory";
import { main } from "./template.ts";

const card = "questions? call the sales desk on 800 555 0100.";
const promo = "free shipping on orders over 50 eur this month.";

test("a block is template on minPages pages and threshold of them; short blocks never are", async () => {
  assert.deepEqual(await main(), {
    defaults: [card],
    minPages: [card, promo],
    threshold: [],
    minChars: [card, "help"]
  });
});

test("a crawl of fewer than minPages pages marks nothing", () => {
  const page = (url: string) => ({
    url,
    segments: [{ text: "A block repeated on every page.", unit: { type: "section" as const, ordinal: 1 } }]
  });
  assert.equal(detectBoilerplate([page("/a"), page("/b")]).templateKeys.size, 0);
});
