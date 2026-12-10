import { describe, expect, it, vi } from "vitest";
import {
  createMcpClientBridgeExecutor,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgeIntakeRecord,
  createMcpToolBridgePlan,
  createMcpToolBridgeRuntimeTools,
  importMcpTools,
  type McpCallToolResult,
  type McpClient
} from "./mcp.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry, createToolMediaAdmissionBudget } from "./tools.js";
import type { AgentSpec, ToolExecutionContext } from "./types.js";

// Synthetic 1x1 PNG and empty PCM WAV; no external files or network.
const image = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9gAAAABJRU5ErkJggg=="
};
const audio = {
  type: "audio" as const,
  mimeType: "audio/wav",
  data: "UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA="
};
const catalog = [{
  name: "capture_screen",
  description: "Read synthetic media.",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
}];
type Adapter = "imported" | "bridge";

async function mediaTool(result: McpCallToolResult, adapter: Adapter) {
  const client: McpClient = { listTools: async () => catalog, callTool: async () => result };
  if (adapter === "imported") return (await importMcpTools(client, { trustedServer: true }))[0]!;
  const intake = createMcpToolBridgeIntakeRecord({
    plan: createMcpToolBridgePlan(catalog, { trustedServer: true, source: "synthetic-media", bridgeTarget: "server" }),
    status: "accepted", reviewerId: "synthetic-reviewer"
  });
  const receipt = createMcpToolBridgeActivationReceipt(createMcpToolBridgeActivationPlan(intake, {
    bridgeAdapterId: "synthetic-adapter", permissionSurfaceReviewed: true, trustProviderReviewed: true
  }));
  expect(receipt.status).toBe("activated");
  return createMcpToolBridgeRuntimeTools(intake, receipt, createMcpClientBridgeExecutor(client))[0]!;
}

describe("W4-P4 native MCP result media", () => {
  for (const adapter of ["imported", "bridge"] as const) {
    it(`${adapter}: sends a native image to the next provider request without base64 in its text`, async () => {
      const original = {
        content: [{ type: "text", text: "Screenshot captured." }, image],
        structuredContent: { width: 1, height: 1 }
      };
      const before = JSON.stringify(original);
      const tool = await mediaTool(original, adapter);
      const model = scriptedModel({
        id: "synthetic-vision", supports: ["text", "image"], toolResultMedia: ["image"],
        turns: [{ toolCalls: [{ id: "capture", name: tool.name, arguments: {} }] }, "Seen the picture."]
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        tools: new ToolRegistry().register(tool)
      });
      const agent: AgentSpec = {
        id: "media-agent", name: "Media test", instructions: "Capture once, then answer.",
        model: model.id, modalities: ["text", "image"], tools: [tool.name], sandbox: { mode: "none" }
      };
      const output = await runtime.run(agent, { input: "Look at the image." });
      expect(output.toolResults).toHaveLength(1);
      expect(output.toolResults[0]).toMatchObject({ ok: true, media: [image] });
      expect(model.requests).toHaveLength(2);
      const message = model.requests[1]!.messages.find((entry) => entry.role === "tool" && entry.toolCallId === "capture");
      expect(Array.isArray(message?.content)).toBe(true);
      if (message === undefined || !Array.isArray(message.content)) throw new Error("Missing native tool message");
      expect(message.content.filter((part) => part.type === "image")).toEqual([image]);
      const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      expect(text).toContain("Screenshot captured.");
      expect(text).not.toContain(image.data);
      expect(output.toolResults[0]?.content).toEqual({
        content: [original.content[0], { type: "image", mimeType: "image/png", mediaAccepted: true }],
        structuredContent: original.structuredContent,
        isError: false
      });
      expect(JSON.stringify(original)).toBe(before);
    });

    it(`${adapter}: emits both image and audio through the registry's admission sink`, async () => {
      const tool = await mediaTool({ content: [image, audio] }, adapter);
      const budget = createToolMediaAdmissionBudget({ maxParts: 2, maxEncodedBytes: 4_096 });
      const result = await new ToolRegistry().register(tool).execute(tool.name, {}, {} as ToolExecutionContext, {
        mediaAdmission: budget, supportsResultMedia: () => true
      });
      expect(result).toMatchObject({ ok: true, media: [image, audio] });
      expect(result.content).toEqual({
        content: [
          { type: "image", mimeType: "image/png", mediaAccepted: true },
          { type: "audio", mimeType: "audio/wav", mediaAccepted: true }
        ],
        isError: false
      });
      expect(budget.snapshot().admittedParts).toBe(2);
      expect(JSON.stringify(result.content)).not.toContain(image.data);
      expect(JSON.stringify(result.content)).not.toContain(audio.data);
    });

    for (const reason of ["budget_exceeded", "provider_unsupported"] as const) {
      it(`${adapter}: respects ${reason} without falling back to base64 text`, async () => {
        const original = { content: [{ type: "text", text: "Text remains useful." }, image] };
        const tool = await mediaTool(original, adapter);
        const budget = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: reason === "budget_exceeded" ? 1 : 4_096 });
        const result = await new ToolRegistry().register(tool).execute(tool.name, {}, {} as ToolExecutionContext, {
          mediaAdmission: budget, supportsResultMedia: () => reason !== "provider_unsupported"
        });
        expect(result).toMatchObject({
          ok: true,
          metadata: { mediaAdmissionOmitted: true, mediaAdmissionOmissionReason: reason }
        });
        expect(result.media).toBeUndefined();
        expect(result.content).toEqual({
          content: [original.content[0], {
            type: "image", mimeType: "image/png", mediaAccepted: false, mediaOmissionReason: reason
          }],
          isError: false
        });
        expect(JSON.stringify(result)).not.toContain(image.data);
        expect(budget.snapshot().admittedParts).toBe(0);
      });
    }

    it(`${adapter}: preserves raw result shapes for callers without a media sink`, async () => {
      const original = { content: [image, audio], structuredContent: { count: 2 } };
      const tool = await mediaTool(original, adapter);
      expect(await tool.execute({}, {} as ToolExecutionContext)).toEqual({ ...original, isError: false });
    });

    it(`${adapter}: leaves text, resources, unknown blocks and malformed media unchanged`, async () => {
      const original = {
        content: [null, 7, { type: "text", text: "unchanged" },
          { type: "resource", resource: { uri: "synthetic:note", text: "note" } },
          { type: "custom", data: "opaque" }, { type: "image", mimeType: "image/png", data: 42 }],
        structuredContent: { ok: true }
      };
      const tool = await mediaTool(original, adapter);
      const emitMedia = vi.fn<NonNullable<ToolExecutionContext["emitMedia"]>>(() => ({ accepted: true }));
      const result = await tool.execute({}, { emitMedia } as ToolExecutionContext);
      expect(result).toEqual({ ...original, isError: false });
      expect(emitMedia).not.toHaveBeenCalled();
    });

    it(`${adapter}: never emits media from failed MCP results`, async () => {
      const tool = await mediaTool({ isError: true, content: [{ type: "text", text: "capture failed" }, image] }, adapter);
      const emitMedia = vi.fn<NonNullable<ToolExecutionContext["emitMedia"]>>(() => ({ accepted: true }));
      await expect(tool.execute({}, { emitMedia } as ToolExecutionContext)).rejects.toThrow("capture failed");
      expect(emitMedia).not.toHaveBeenCalled();
    });
  }
});
