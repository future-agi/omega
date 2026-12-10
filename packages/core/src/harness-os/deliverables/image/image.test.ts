import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelResponse } from "../../../types.js";
import type { ImageProvider } from "../../../vertex-imagen.js";
import { imageGenerator } from "./generator.js";
import type { ImageSpec } from "./generator.js";

function geminiStub(): ModelProvider {
  const plan = JSON.stringify({
    title: "Launch Poster",
    prompt: "A crisp product-launch poster, dramatic studio lighting, teal accent.",
    alt: "A polished product-launch poster.",
    aspectRatio: "16:9",
    negativePrompt: "blurry, extra text"
  });
  return {
    id: "gemini-stub",
    async generate(): Promise<ModelResponse> {
      return { content: plan };
    }
  };
}

function imageStub(): ImageProvider {
  const onePixel = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return {
    id: "imagen-stub",
    async generateImages(prompt, options) {
      expect(prompt).toContain("product-launch poster");
      expect(options?.aspectRatio).toBe("16:9");
      expect(options?.negativePrompt).toContain("blurry");
      return [{ bytes: onePixel, mime: "image/png" }];
    }
  };
}

describe("image deliverable engine", () => {
  it("generates a REAL image when an image provider is present", async () => {
    const { title, spec } = await imageGenerator.generate({ prompt: "launch poster" }, { gemini: geminiStub(), image: imageStub() });
    expect(title).toBe("Launch Poster");
    const s = spec as ImageSpec;
    expect(s.image?.dataUri.startsWith("data:image/png;base64,")).toBe(true);
    expect(s.metadata?.mediaUnavailable).toBeUndefined();
    expect(imageGenerator.render(s)).toContain("<img");
  });

  it("honestly degrades to a production prompt when no image provider is wired", async () => {
    const { spec } = await imageGenerator.generate({ prompt: "launch poster" }, { gemini: geminiStub() });
    const s = spec as ImageSpec;
    expect(s.image).toBeUndefined();
    expect(s.prompt).toContain("product-launch poster");
    expect(s.metadata?.mediaUnavailable).toBe(true);
    expect(imageGenerator.render(s)).toContain("Image rendering unavailable");
  });

  it("exports raw image bytes and html", async () => {
    const { spec } = await imageGenerator.generate({ prompt: "launch poster" }, { gemini: geminiStub(), image: imageStub() });
    const image = await imageGenerator.export!(spec as ImageSpec, "image");
    expect(image.mime).toBe("image/png");
    expect(image.filename.endsWith(".png")).toBe(true);
    const html = await imageGenerator.export!(spec as ImageSpec, "html");
    expect(html.mime).toBe("text/html");
  });
});
