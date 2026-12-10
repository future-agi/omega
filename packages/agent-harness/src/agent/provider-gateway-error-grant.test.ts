// Omega's own model clients turn on the gateway-status resend grant (resendGatewayErrorStatus); the core default is off.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, createRetryingModelProvider } from "@omega/core";
import { resolveModelProvider } from "./provider.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core,
    createRetryingModelProvider: vi.fn(core.createRetryingModelProvider),
    createProviderFromModel: vi.fn(core.createProviderFromModel) };
});

function saFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "grant-"));
  const file = join(dir, "sa.json");
  writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", project_id: "p",
    private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) }));
  return file;
}

beforeEach(() => { vi.mocked(createRetryingModelProvider).mockClear(); vi.mocked(createProviderFromModel).mockClear(); });

describe("harness provider gateway-status resend grant", () => {
  it("the vertex provider asks for the gateway-status resend grant when model retry is on", () => {
    resolveModelProvider("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: saFile() } });
    expect(createRetryingModelProvider).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ resendGatewayErrorStatus: true });
  });

  it("the vertex provider adds no retry wrapper when model retry is off", () => {
    resolveModelProvider("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: saFile(), OMEGA_MODEL_RETRY: "off" } });
    expect(createRetryingModelProvider).not.toHaveBeenCalled();
  });

  it("the vertex MaaS provider asks for the gateway-status resend grant when model retry is on", () => {
    resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: saFile() } });
    expect(createRetryingModelProvider).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ resendGatewayErrorStatus: true });
  });

  it("the vertex MaaS provider adds no retry wrapper when model retry is off", () => {
    resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: saFile(), OMEGA_MODEL_RETRY: "off" } });
    expect(createRetryingModelProvider).not.toHaveBeenCalled();
  });

  it("a vendor provider asks for the gateway-status resend grant when model retry is on", () => {
    resolveModelProvider("openai:gpt-4o-mini", { env: { OPENAI_API_KEY: "test-key" } });
    expect(createProviderFromModel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toMatchObject({ resendGatewayErrorStatus: true });
  });

  it("a vendor provider is built with retry disabled when model retry is off", () => {
    resolveModelProvider("openai:gpt-4o-mini", { env: { OPENAI_API_KEY: "test-key", OMEGA_MODEL_RETRY: "off" } });
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toBe(false);
  });
});
