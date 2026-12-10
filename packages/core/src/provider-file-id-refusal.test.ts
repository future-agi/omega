import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  OmegaRuntime,
  PROVIDER_FILE_ID_NOT_ALLOWED_CODE,
  PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE,
  ProviderFileIdNotAllowedError,
  ProviderRegistry,
  assertNoProviderFileReference,
  findProviderFileReference
} from "./index.js";

describe("findProviderFileReference", () => {
  it("finds a part with providerFileId at any depth and names its place", () => {
    expect(findProviderFileReference([{ type: "image", providerFileId: "file_1" }])).toBe("/0/providerFileId");
    expect(findProviderFileReference({ history: [{ role: "user", content: [{ type: "file", providerFileId: "f" }] }] }))
      .toBe("/history/0/content/0/providerFileId");
    expect(findProviderFileReference({ a: { b: { "x/y": { provider_file_id: "f" } } } })).toBe("/a/b/x~1y/provider_file_id");
  });
  it("passes data, url and plain values", () => {
    expect(findProviderFileReference([{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "file", url: "https://x/y.pdf" }, "text", 4, null])).toBeUndefined();
    expect(findProviderFileReference({ type: "image", providerFileId: undefined })).toBeUndefined();
    expect(findProviderFileReference("providerFileId")).toBeUndefined();
  });
  it("survives a cycle and does not read inherited keys", () => {
    const loop: Record<string, unknown> = { a: 1 };
    loop.self = loop;
    expect(findProviderFileReference(loop)).toBeUndefined();
    loop.part = { type: "image", providerFileId: "f" };
    expect(findProviderFileReference(loop)).toBe("/part/providerFileId");
    expect(findProviderFileReference(Object.create({ providerFileId: "f" }))).toBeUndefined();
  });
  it("throws a typed error with a fixed message", () => {
    expect(() => assertNoProviderFileReference({ n: [{ providerFileId: "secret_id" }] })).toThrow(ProviderFileIdNotAllowedError);
    try { assertNoProviderFileReference({ n: [{ providerFileId: "secret_id" }] }); } catch (error) {
      expect((error as ProviderFileIdNotAllowedError).code).toBe(PROVIDER_FILE_ID_NOT_ALLOWED_CODE);
      expect((error as Error).message).toBe(PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE);
      expect((error as Error).message).not.toContain("secret_id");
      expect((error as ProviderFileIdNotAllowedError).path).toBe("/n/0/providerFileId");
    }
    expect(() => assertNoProviderFileReference({ n: [{ data: "AAAA" }] })).not.toThrow();
  });
});

describe("in-process use of providerFileId", () => {
  it("runtime.run sends a file source to the Anthropic provider", async () => {
    const bodies: Array<{ messages: Array<{ content: unknown[] }> }> = [];
    const provider = new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "key",
      fetch: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: "msg_1", model: "claude-test", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming: "off" });
    await runtime.run({ id: "a", instructions: "x", model: "anthropic", sandbox: { mode: "none" } } as never, {
      input: [{ type: "text", text: "read it" }, { type: "file", mimeType: "application/pdf", providerFileId: "file_pdf1" }]
    });
    const content = bodies[0]!.messages[0]!.content as Array<{ type: string; source?: { type: string; file_id: string } }>;
    expect(content.find((part) => part.type === "document")?.source).toEqual({ type: "file", file_id: "file_pdf1" });
  });
});
