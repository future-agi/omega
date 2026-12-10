import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MemoryIngestError, pdfConnector, textConnector } from "@omega/memory";
import { html, main, pdf, tabular, text } from "./connectors.ts";

test("tabular: one self-describing segment per row, the empty row dropped", async () => {
  assert.deepEqual(await tabular(), [
    'vendors row 1 "vendor_id: V-100\\nvendor: Kestrel Logistics\\ncity: Porto\\nannual_value: 64200"',
    'vendors row 2 "vendor_id: V-200\\nvendor: Ebro Fibres, S.L.\\ncity: Zaragoza\\nannual_value: 51000"'
  ]);
});

test("html: one segment per heading section, chrome inside <main> dropped and reported", async () => {
  assert.deepEqual(await html(), {
    sections: ["Refund policy > Refund policy", "Refund policy > Refund policy > Damaged goods"],
    dropped: [
      'chrome removed: class="cookie-banner" matches the chrome pattern',
      "chrome removed: <aside> is chrome by HTML semantics"
    ]
  });
});

test("pdf: one segment per page with text; an image-only page is dropped; a scan is refused", async () => {
  assert.deepEqual(await pdf(), {
    pages: ["page 1", "page 2"],
    dropped: ["page 3: page yielded no extractable text (image-only or unsupported filter)"]
  });
  const scanned = new Uint8Array(readFileSync(new URL("./fixtures/scanned.pdf", import.meta.url)));
  assert.throws(() => pdfConnector().parse({ uri: "file:///scanned.pdf", bytes: scanned }), (error) => {
    assert.ok(error instanceof MemoryIngestError);
    assert.equal(error.code, "MEMING_UNREADABLE_SOURCE");
    assert.match(error.message, /no extractable text on any of them/);
    return true;
  });
  assert.throws(() => pdfConnector().parse({ uri: "file:///x.pdf", text: "%PDF-1.4" }), { code: "MEMING_UNREADABLE_SOURCE" });
});

test("text: the whole file is one document segment; binary content is refused", async () => {
  assert.deepEqual(await text(), [{ type: "document", ordinal: 1, sourceStart: 0, sourceEnd: 257, format: "markdown" }]);
  assert.throws(() => textConnector().parse({ uri: "file:///x.txt", text: "a\u0000b" }), { code: "MEMING_UNREADABLE_SOURCE" });
  assert.ok(Object.keys(await main()).length === 4);
});
