import { describe, expect, it } from "vitest";
import { isJsonReceipt, isJsonReceiptLine } from "./json-receipt.js";

/** OMEGA-QA-010 — what counts as a `--json` receipt, and what must stay ordinary prose. */
describe("isJsonReceipt", () => {
  it("recognises a single-line `--json` receipt", () => {
    expect(isJsonReceipt('{"agents":{"model":"echo"}}')).toBe(true);
    expect(isJsonReceipt('{"setupVerify":{"ok":true}}\n')).toBe(true);
  });

  it("recognises a pretty-printed receipt and a top-level array", () => {
    expect(isJsonReceipt('{\n  "readiness": {\n    "ok": false\n  }\n}')).toBe(true);
    expect(isJsonReceipt('[{"id":"researcher"}]')).toBe(true);
  });

  it("rejects prose, a truncated document, and a receipt with a human preamble", () => {
    expect(isJsonReceipt("  config:\n    backend            : echo")).toBe(false);
    expect(isJsonReceipt('{"agents":{"model":"echo"')).toBe(false);
    expect(isJsonReceipt("{this is not json but it does open with a brace}")).toBe(false);
    expect(isJsonReceipt('Signed export\n{"profiles":{"action":"export"}}')).toBe(false);
  });

  it("rejects a bare scalar and an empty string", () => {
    expect(isJsonReceipt("42")).toBe(false);
    expect(isJsonReceipt('"a string"')).toBe(false);
    expect(isJsonReceipt("")).toBe(false);
  });
});

describe("isJsonReceiptLine", () => {
  it("finds the machine payload line of a prose+JSON receipt", () => {
    const receipt = ["  Signed export — profile \"qa-tenant\"", '{"profiles":{"action":"export"}}'];
    expect(receipt.map(isJsonReceiptLine)).toEqual([false, true]);
  });

  it("does not treat one line of a pretty-printed document as a document", () => {
    expect(isJsonReceiptLine('  "readiness": {')).toBe(false);
  });
});
