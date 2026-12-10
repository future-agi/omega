// Omega's own model clients turn on the gateway-status resend grant (resendGatewayErrorStatus); the core default is off.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "@omega/core";
import { coreRouteProvider } from "./run-spec-file.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, createProviderFromModel: vi.fn(core.createProviderFromModel) };
});

beforeEach(() => { vi.mocked(createProviderFromModel).mockClear(); });

describe("omega run provider gateway-status resend grant", () => {
  it("the run provider asks for the gateway-status resend grant when model retry is on", () => {
    coreRouteProvider("openai", "gpt-4o-mini", { OPENAI_API_KEY: "test-key" });
    expect(createProviderFromModel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toMatchObject({ resendGatewayErrorStatus: true });
  });

  it("the run provider is built with retry disabled when model retry is off", () => {
    coreRouteProvider("openai", "gpt-4o-mini", { OPENAI_API_KEY: "test-key", OMEGA_MODEL_RETRY: "off" });
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toBe(false);
  });
});
