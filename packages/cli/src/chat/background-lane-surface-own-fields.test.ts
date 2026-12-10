import { afterEach, describe, expect, it } from "vitest";
import { formatBackgroundContinueReceipt, type BackgroundContinueReceiptResult } from "./background-lane-surface.js";

function pollute(key: string, value: unknown): void {
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
}

describe("formatBackgroundContinueReceipt own-field reads", () => {
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>).status;
  });

  it("does not report an inherited status in the JSON receipt", () => {
    const result = { ok: false, id: "bg-1", reason: "not_found" } as BackgroundContinueReceiptResult;
    try {
      pollute("status", "failed");
      const receipt = JSON.parse(formatBackgroundContinueReceipt(result, true)) as { continueTask: Record<string, unknown> };
      expect(Object.hasOwn(receipt.continueTask, "status")).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>).status;
    }
  });

  it("does not print an inherited status in the refusal text", () => {
    const result = { ok: false, id: "bg-1", reason: "not_found" } as BackgroundContinueReceiptResult;
    try {
      pollute("status", "failed");
      const text = formatBackgroundContinueReceipt(result, false);
      expect(text).toContain("(not_found).");
      expect(text).not.toContain("status failed");
    } finally {
      delete (Object.prototype as Record<string, unknown>).status;
    }
  });

  it("still reports an own status", () => {
    const result = { ok: false, id: "bg-1", reason: "background_runtime_not_ready", status: "failed" } as BackgroundContinueReceiptResult;
    const receipt = JSON.parse(formatBackgroundContinueReceipt(result, true)) as { continueTask: Record<string, unknown> };
    expect(receipt.continueTask.status).toBe("failed");
    expect(formatBackgroundContinueReceipt(result, false)).toContain("(background_runtime_not_ready, status failed).");
  });
});
