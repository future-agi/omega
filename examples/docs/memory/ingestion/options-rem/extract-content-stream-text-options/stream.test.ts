import assert from "node:assert/strict";
import { test } from "node:test";
import { extractContentStreamText } from "@omega/memory";
import { main } from "./stream.ts";

test("the font set in one stream reaches the next through textState; the budget counts output", async () => {
  assert.deepEqual(await main(), {
    page: ["Supplier terms", "Net 30 days\nLate fee 2%"],
    fonts: ["F1", "F1", "F1"],
    latin1: "Supplier terms",
    fits: "Net 30 days\nLate fee 2%",
    over: "MEMING_UNREADABLE_SOURCE"
  });
});

test("without textState each stream starts with no font", () => {
  const fonts: (string | undefined)[] = [];
  const decodeText = (bytes: Uint8Array, font: string | undefined) => {
    fonts.push(font);
    return new TextDecoder("latin1").decode(bytes);
  };
  extractContentStreamText("BT /F1 11 Tf (a) Tj ET", { decodeText });
  extractContentStreamText("BT (b) Tj ET", { decodeText });
  assert.deepEqual(fonts, ["F1", undefined]);
});

test("with decodeText the budget counts the decoded characters, not the operand bytes", () => {
  const expand = (bytes: Uint8Array) => "x".repeat(bytes.length * 4);
  assert.equal(extractContentStreamText("BT (ab) Tj ET", { maxOutputChars: 5 }), "ab");
  assert.throws(() => extractContentStreamText("BT (ab) Tj ET", { maxOutputChars: 5, decodeText: expand }), {
    code: "MEMING_UNREADABLE_SOURCE",
    message: /5-character stream budget/
  });
});

test("without decodeText, octal escapes are read as Latin-1", () => {
  assert.equal(extractContentStreamText("BT (caf\\351) Tj ET"), "café");
});
