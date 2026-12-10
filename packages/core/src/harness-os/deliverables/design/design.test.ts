import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelResponse } from "../../../types.js";
import type { ImageProvider } from "../../../vertex-imagen.js";
import { designGenerator } from "./generator.js";
import type { DesignSpec } from "./types.js";

/** A gemini stub returning a fixed design concept JSON. */
function geminiStub(): ModelProvider {
  const concept = JSON.stringify({
    title: "Neon Market",
    concept: "A vibrant night-market poster.",
    palette: [{ name: "Magenta", hex: "#e0218a" }, { name: "Cyan", hex: "#22d3ee" }],
    assets: [
      { prompt: "A neon-lit night market, rain-slick street, cinematic.", caption: "Hero", aspectRatio: "9:16" },
      { prompt: "A close-up of glowing paper lanterns.", caption: "Detail", aspectRatio: "1:1" }
    ]
  });
  return {
    id: "gemini-stub",
    async generate(): Promise<ModelResponse> {
      return { content: concept };
    }
  };
}

/** An image stub returning a 1x1 png for every prompt. */
function imageStub(): ImageProvider {
  const onePixel = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]); // png magic — enough for the test
  return {
    id: "imagen-stub",
    async generateImages() {
      return [{ bytes: onePixel, mime: "image/png" }];
    }
  };
}

describe("design deliverable engine", () => {
  it("generates a concept + REAL images when an image provider is present", async () => {
    const { title, spec } = await designGenerator.generate({ prompt: "a night market poster" }, { gemini: geminiStub(), image: imageStub() });
    expect(title).toBe("Neon Market");
    const s = spec as DesignSpec;
    expect(s.palette).toHaveLength(2);
    expect(s.assetPrompts).toHaveLength(2);
    expect(s.images).toHaveLength(2);
    expect(s.images[0]!.dataUri.startsWith("data:image/png;base64,")).toBe(true);
    expect(s.metadata?.imagesUnavailable).toBeUndefined();
    expect(designGenerator.render(s)).toContain("Neon Market");
  });

  it("HONESTLY degrades to concept + prompts when NO image provider is wired (never a fake image)", async () => {
    const { spec } = await designGenerator.generate({ prompt: "a night market poster" }, { gemini: geminiStub() });
    const s = spec as DesignSpec;
    expect(s.images).toHaveLength(0);
    expect(s.assetPrompts).toHaveLength(2); // the art direction survives
    expect(s.metadata?.imagesUnavailable).toBe(true);
    const html = designGenerator.render(s);
    expect(html).toContain("Image rendering unavailable");
    expect(html).toContain("Asset 1");
  });

  it("degrades honestly when the image model FAILS (no access / safety / outage), never hard-fails", async () => {
    const failing: ImageProvider = {
      id: "failing",
      async generateImages() {
        throw new Error("404 model not found");
      }
    };
    const { spec } = await designGenerator.generate({ prompt: "x" }, { gemini: geminiStub(), image: failing });
    const s = spec as DesignSpec;
    expect(s.images).toHaveLength(0);
    expect(s.metadata?.imagesUnavailable).toBe(true);
  });

  it("exports png from a rendered image + html always", async () => {
    const { spec } = await designGenerator.generate({ prompt: "x" }, { gemini: geminiStub(), image: imageStub() });
    const png = await designGenerator.export!(spec as DesignSpec, "png");
    expect(png.mime).toBe("image/png");
    expect(png.filename.endsWith(".png")).toBe(true);
    const html = await designGenerator.export!(spec as DesignSpec, "html");
    expect(html.mime).toBe("text/html");
  });
});
