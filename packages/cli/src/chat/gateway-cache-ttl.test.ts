import { describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createGatewayChatProvider } from "./gateway-billed-cost.js";

// The gateway provider forwards the cache-write lifetime of the model it wraps, so a hard budget reserves
// one-hour writes at their own rate. (Today's gateway model declares none; this keeps the field from being dropped.)
const inner = (ttl?: "5m" | "1h"): ModelProvider => ({ id: "gw", supports: ["text"], ...(ttl === undefined ? {} : { cacheWriteTtl: ttl }),
  async generate() { throw new Error("not called"); } });
const state = vi.hoisted(() => ({ current: undefined as unknown as ModelProvider }));
vi.mock("@omega/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@omega/core")>()), gatewayModel: () => state.current }));

describe("createGatewayChatProvider forwards cacheWriteTtl", () => {
  it("carries a one-hour lifetime", () => {
    state.current = inner("1h");
    expect(createGatewayChatProvider({} as NodeJS.ProcessEnv).cacheWriteTtl).toBe("1h");
  });
  it("leaves it absent when the model declares none (control)", () => {
    state.current = inner();
    expect("cacheWriteTtl" in createGatewayChatProvider({} as NodeJS.ProcessEnv)).toBe(false);
  });
});
