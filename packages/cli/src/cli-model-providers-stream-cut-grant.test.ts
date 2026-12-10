// Omega's own model clients turn on the stream-cut resend grant (resendStreamCutBeforeOutput); the core default is off.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "@omega/core";
import { createCliModelProvider } from "./cli-model-providers.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, createProviderFromModel: vi.fn(core.createProviderFromModel) };
});

beforeEach(() => { vi.mocked(createProviderFromModel).mockClear(); });

describe("cli vendor provider stream-cut resend grant", () => {
  it("a vendor provider asks for the stream-cut resend grant when model retry is on", () => {
    createCliModelProvider("openai", ["--model", "gpt-4o-mini"], { OPENAI_API_KEY: "test-key" });
    expect(createProviderFromModel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toMatchObject({ resendStreamCutBeforeOutput: true });
  });

  it("a vendor provider is built with retry disabled when model retry is off", () => {
    createCliModelProvider("openai", ["--model", "gpt-4o-mini"], { OPENAI_API_KEY: "test-key", OMEGA_MODEL_RETRY: "off" });
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toBe(false);
  });
});
