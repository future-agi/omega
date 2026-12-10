import { describe, expect, it, vi } from "vitest";
import { StudioClient } from "./client/client.js";
import { listInterrupts, type StudioInterruptQuery } from "./client/controls.js";
import { parseStudioPriceModel } from "./prices.js";
import { isStudioInterruptedStep, STUDIO_WORKER_EXIT_PREFIX } from "./worker-exit.js";

describe("composed protocol own-field boundaries", () => {
  it("omits an inherited interrupt status but sends an own filter", async () => {
    const paths: string[] = [];
    const api = new StudioClient({ baseUrl: "http://127.0.0.1:4191", token: "keyless-fixture", fetch: async (input) => {
      paths.push(String(input));
      return new Response('{"interrupts":[]}', { status: 200, headers: { "content-type": "application/json" } });
    } });
    await listInterrupts(api, Object.create({ status: "all" }) as StudioInterruptQuery);
    await listInterrupts(api, { status: "resolved" });
    expect(paths).toEqual(["http://127.0.0.1:4191/studio/v1/interrupts", "http://127.0.0.1:4191/studio/v1/interrupts?status=resolved"]);
  });

  it("requires an own failed status to mark a worker-interrupted step", () => {
    const error = `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}123) stopped`;
    const inherited = Object.assign(Object.create({ status: "failed" }), { error }) as { error: string };
    expect(isStudioInterruptedStep(inherited)).toBe(false);
    expect(isStudioInterruptedStep({ status: "failed", error })).toBe(true);
    expect(isStudioInterruptedStep(undefined)).toBe(false);
  });

  it("rejects model-id whitespace and controls even when RegExp.test is replaced", () => {
    const changed = vi.spyOn(RegExp.prototype, "test").mockReturnValue(true);
    const rejected: string[] = [];
    const bad = ["", "bad id", "bad\tmodel", "bad\u0000model", "bad model", "bad﻿model", "x".repeat(201)];
    let good: string;
    try {
      for (const value of bad) { try { parseStudioPriceModel(value); } catch { rejected.push(value); } }
      good = parseStudioPriceModel("fixture:model-1");
    } finally { changed.mockRestore(); }
    expect(rejected).toEqual(bad);
    expect(good!).toBe("fixture:model-1");
    expect(parseStudioPriceModel("x".repeat(200))).toHaveLength(200);
  });
});
