import { afterEach, describe, expect, it, vi } from "vitest";
import { modelResponseFinishReasons } from "./model-finish-reason.js";
import type { ModelResponse } from "./types.js";

const ending = (raw: unknown): ModelResponse => ({ content: "", raw } as ModelResponse);
const KEYS = ["finishReason", "stopReason", "finishReasons", "stop_reason", "finish_reason", "done_reason", "doneReason",
  "incomplete_details", "choices", "candidates", "modelRouter", "providerRaw"] as const;

describe("modelResponseFinishReasons reads provider fields as own fields (P-POLL)", () => {
  afterEach(() => {
    for (const key of KEYS) delete (Object.prototype as Record<string, unknown>)[key];
    delete (Array.prototype as unknown as Record<string, unknown>)["0"];
  });

  it.each(KEYS)("ignores %s that only Object.prototype holds", (key) => {
    const value = key === "finishReasons" ? ["length"] : key === "incomplete_details" ? { reason: "max_output_tokens" }
      : key === "choices" ? [{ finish_reason: "length" }] : key === "candidates" ? [{ finishReason: "MAX_TOKENS" }]
      : key === "modelRouter" ? { providerId: "x" } : key === "providerRaw" ? { finishReason: "MAX_TOKENS" } : "length";
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
    expect(modelResponseFinishReasons(ending({}))).toEqual([]);
  });

  it("never runs a getter that only Object.prototype holds", () => {
    const read = vi.fn(() => "length");
    Object.defineProperty(Object.prototype, "finishReason", { get: read, configurable: true });
    expect(modelResponseFinishReasons(ending({ choices: [{}] }))).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("skips array entries that only the array's prototype holds", () => {
    Object.defineProperty(Array.prototype, "0", { value: { finish_reason: "length" }, configurable: true, writable: true, enumerable: false });
    expect(modelResponseFinishReasons(ending({ choices: new Array(1) }))).toEqual([]);
  });

  it("CONTROL: keeps own fields, own entries and router-nested provider endings", () => {
    expect(modelResponseFinishReasons(ending({ finishReason: "STOP", choices: [{ finish_reason: "length" }], candidates: [{ finishReason: "MAX_TOKENS" }] })))
      .toEqual(["STOP", "length", "MAX_TOKENS"]);
    expect(modelResponseFinishReasons(ending({ modelRouter: { providerId: "a" }, providerRaw: { stop_reason: "max_tokens" } })))
      .toEqual(["max_tokens"]);
    expect(modelResponseFinishReasons(ending({ incomplete_details: { reason: "max_output_tokens" } }))).toEqual(["max_output_tokens"]);
  });

  it("CONTROL: keeps endings a class-instance SDK response holds on its own prototype", () => {
    class SdkResponse { get finishReason() { return "length"; } }
    class SdkChoice { get finish_reason() { return "stop"; } }
    expect(modelResponseFinishReasons(ending(Object.assign(new SdkResponse(), { choices: [new SdkChoice()] }))))
      .toEqual(["length", "stop"]);
  });
});
