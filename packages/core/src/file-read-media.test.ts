import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFullAccessAgentToolkit,
  createToolMediaAdmissionBudget,
  FILE_READ_MAX_BYTES,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  VIEW_IMAGE_MAX_BYTES,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolExecutionContext
} from "./index.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
// Transport fixtures exercise the existing magic-byte detector, not an image decoder.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
const webp = Buffer.from("RIFF\x04\x00\x00\x00WEBP", "binary");
const agent: AgentSpec = {
  id: "file-read-media-agent", name: "Media reader", instructions: "Read the file.",
  model: "file-read-media-provider", tools: ["file_read"], sandbox: { mode: "local" }
};

class RecordingReadSandbox extends LocalSandbox {
  readonly maxBytesSeen: Array<number | undefined> = [];
  override async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    this.maxBytesSeen.push(maxBytes);
    return super.readFileBytes(filePath, maxBytes);
  }
  override async readFile(): Promise<string> {
    throw new Error("file_read must never fall back to an unbounded string read");
  }
}

let root: string;
let sandbox: RecordingReadSandbox;
let registry: ToolRegistry;
const context = (): ToolExecutionContext => ({
  runId: "file-read-media-run", traceId: "file-read-media-trace", sessionId: "file-read-media-session",
  agent, sandbox,
  remember: async () => { throw new Error("not used"); },
  learn: async () => undefined
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-file-read-media-"));
  sandbox = new RecordingReadSandbox(root);
  registry = new ToolRegistry();
  // Same core assembly as buildHarnessToolkit, with no view_image opt-in.
  const toolkit = createFullAccessAgentToolkit({ enableForge: false, enableCompose: false, enableToolSearch: true });
  for (const tool of toolkit.tools) registry.register(tool);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("harness file_read media", () => {
  it.each([
    ["pixel.png", "image/png", png],
    ["pixel.jpg", "image/jpeg", jpeg],
    ["pixel.jpeg", "image/jpeg", jpeg],
    ["pixel.gif", "image/gif", gif],
    ["pixel.webp", "image/webp", webp]
  ] as const)("attaches %s as an image content part", async (filePath, mimeType, bytes) => {
    await writeFile(path.join(root, filePath), bytes);
    const result = await registry.execute("file_read", { path: filePath }, context());
    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({ path: filePath, attached: true, bytes: bytes.length, mimeType });
    expect(result.media).toEqual([{ type: "image", mimeType, data: bytes.toString("base64"), imageDetail: "original" }]);
    expect(JSON.stringify(result.content)).not.toContain(bytes.toString("base64"));
  });

  it("reads a renamed PNG up to the image cap without emitting a truncated prefix", async () => {
    const bytes = Buffer.alloc(VIEW_IMAGE_MAX_BYTES);
    png.copy(bytes);
    await writeFile(path.join(root, "pixels.data"), bytes);
    const result = await registry.execute("file_read", { path: "pixels.data" }, context());
    expect(result.content).toMatchObject({ attached: true, bytes: VIEW_IMAGE_MAX_BYTES, mimeType: "image/png" });
    expect(result.media).toEqual([{ type: "image", mimeType: "image/png", data: bytes.toString("base64"), imageDetail: "original" }]);
    expect(sandbox.maxBytesSeen).toEqual([FILE_READ_MAX_BYTES + 1, VIEW_IMAGE_MAX_BYTES + 1]);
  });

  it("rejects an oversized PNG at the image cap before attaching any bytes", async () => {
    const filePath = path.join(root, "huge.png");
    await writeFile(filePath, png);
    await truncate(filePath, VIEW_IMAGE_MAX_BYTES + 1);
    const result = await registry.execute("file_read", { path: "huge.png" }, context());
    expect(result.ok).toBe(true);
    expect(result.content).toMatchObject({ ok: false, tooLarge: true, maxBytes: VIEW_IMAGE_MAX_BYTES });
    expect(result.media).toBeUndefined();
    expect(sandbox.maxBytesSeen).toEqual([FILE_READ_MAX_BYTES + 1, VIEW_IMAGE_MAX_BYTES + 1]);
  });

  it("keeps PDF extraction and line-window continuation as text", async () => {
    await writeFile(path.join(root, "memo.pdf"), pdfFixture());
    const first = await registry.execute("file_read", { path: "memo.pdf", limit: 1 }, context());
    expect(first).toMatchObject({ ok: true, content: {
      format: "PDF document", content: "[page 1 of 1]", truncated: true, nextOffset: 2
    } });
    const rest = await registry.execute("file_read", { path: "memo.pdf", offset: 2 }, context());
    expect(rest).toMatchObject({ ok: true, content: { format: "PDF document", content: "Readable PDF text\n", truncated: false } });
    expect(first.media).toBeUndefined();
    expect(rest.media).toBeUndefined();
  });

  it("keeps the existing unknown-binary label without emitting bytes", async () => {
    const bytes = Buffer.from([0x01, 0x00, 0x02, 0x03]);
    await writeFile(path.join(root, "unknown.bin"), bytes);
    const result = await registry.execute("file_read", { path: "unknown.bin" }, context());
    expect(result).toMatchObject({ ok: true, content: { ok: false, binary: true, format: "binary data", bytes: bytes.length } });
    expect(result.content).not.toHaveProperty("content");
    expect(result.media).toBeUndefined();
    expect(sandbox.maxBytesSeen).toEqual([FILE_READ_MAX_BYTES + 1]);
  });

  it("keeps malformed GIFs as binary labels", async () => {
    await writeFile(path.join(root, "broken.gif"), gif.subarray(0, 13));
    const result = await registry.execute("file_read", { path: "broken.gif" }, context());
    expect(result).toMatchObject({ ok: true, content: { ok: false, binary: true, format: "GIF image" } });
    expect(result.media).toBeUndefined();
  });

  it("falls back to the existing label when the media budget is exhausted", async () => {
    await writeFile(path.join(root, "pixel.png"), png);
    const result = await registry.execute("file_read", { path: "pixel.png" }, context(), {
      mediaAdmission: createToolMediaAdmissionBudget({ maxParts: 0, maxEncodedBytes: 0 })
    });
    expect(result).toMatchObject({ ok: true, content: { ok: false, binary: true, format: "PNG image" } });
    expect(result.content).not.toHaveProperty("attached");
    expect(result.media).toBeUndefined();
  });

  it("keeps the existing label when invoked without a media sink", async () => {
    await writeFile(path.join(root, "pixel.png"), png);
    const result = await registry.get("file_read")!.execute({ path: "pixel.png" }, context());
    expect(result).toMatchObject({ ok: false, binary: true, format: "PNG image" });
    expect(result).not.toHaveProperty("attached");
  });

  it.each([true, false])("delivers a model-visible tool image only when provider image support is %s", async (imageSupport) => {
    await writeFile(path.join(root, "pixel.png"), png);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: agent.model,
      supports: imageSupport ? ["text", "image"] : ["text"],
      ...(imageSupport ? { toolResultMedia: ["image"] as const } : {}),
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        return requests.length === 1
          ? { content: "Reading.", toolCalls: [{ id: "read-image", name: "file_read", arguments: { path: "pixel.png" } }] }
          : { content: "Finished." };
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, sandboxFactory: () => sandbox });
    const output = await runtime.run(agent, { input: "Read pixel.png." });
    expect(output.toolResults[0]?.ok).toBe(true);
    const message = requests.at(-1)!.messages.find((entry) => entry.role === "tool");
    expect(message).toBeDefined();
    if (imageSupport) {
      expect(message?.content).toEqual([
        expect.objectContaining({ type: "text" }),
        { type: "image", mimeType: "image/png", data: png.toString("base64"), imageDetail: "original" }
      ]);
    } else {
      expect(typeof message?.content).toBe("string");
      expect(String(message?.content)).toContain("not a file_read text source");
      expect(String(message?.content)).not.toContain(png.toString("base64"));
      expect(output.toolResults[0]?.media).toBeUndefined();
      expect(output.toolResults[0]?.content).not.toHaveProperty("attached");
    }
  });
});

function pdfFixture(): Uint8Array {
  const stream = "BT /F1 12 Tf 72 720 Td (Readable PDF text) Tj ET";
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R>>>>>>",
    "<</Type/Page/Parent 2 0 R/Contents 4 0 R>>",
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"
  ];
  return new TextEncoder().encode("%PDF-1.4\n" + objects.map((body, index) =>
    `${index + 1} 0 obj\n${body}\nendobj\n`
  ).join("") + "trailer<</Root 1 0 R/Size 6>>\n%%EOF\n");
}
