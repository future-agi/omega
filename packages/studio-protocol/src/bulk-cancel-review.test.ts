import { describe, expect, it } from "vitest";
import { parseStudioBulkCancelRequest } from "./stream-modes.js";

describe("bulk cancel Unicode preflight regressions", () => {
  it.each(["\ud800", "\udfff", "prefix\ud800suffix", "\ud800\ud800", "\udc00\ud800"])("rejects unpaired surrogates %j at the precise selector path", id => {
    for (const [body, path] of [
      [{ runIds: ["valid", id] }, "$.runIds[1]"],
      [{ threadId: id, status: "all" }, "$.threadId"]
    ] as const) {
      expect(() => parseStudioBulkCancelRequest(body)).toThrowError(expect.objectContaining({
        code: "invalid_request", status: 400, details: { path }
      }));
    }
  });
  it.each(["run-\u{1f680}", "\u{10000}-\u{10ffff}"])("preserves supplementary Unicode %j", id => {
    expect(parseStudioBulkCancelRequest({ runIds: [id] })).toEqual({ runIds: [id], action: "interrupt" });
    expect(parseStudioBulkCancelRequest({ threadId: id, status: "all" })).toEqual({ threadId: id, status: "all", action: "interrupt" });
    expect(() => encodeURIComponent(id)).not.toThrow();
  });
});
