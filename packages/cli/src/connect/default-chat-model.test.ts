import { describe, expect, it } from "vitest";
import { defaultListedModel, plainlyNotChatModel } from "./default-chat-model.js";
import { VENDOR_PROFILES } from "./vendor-metadata.js";

describe("which listed model chat starts on", () => {
  it("knows embedding, ranking, speech, image and video models by their ids", () => {
    for (const id of [
      "text-embedding-3-small",
      "nomic-embed-text",
      "rerank-v3.5",
      "omni-moderation-latest",
      "tts-1",
      "gpt-4o-mini-tts",
      "whisper-large-v3-turbo",
      "gpt-4o-transcribe",
      "dall-e-3",
      "gpt-image-1",
      "imagen-4.0-generate-001",
      "black-forest-labs/FLUX.1-schnell",
      "stabilityai/stable-diffusion-3.5-large",
      "sora-2",
      "veo3",
    ])
      expect([id, plainlyNotChatModel(id)]).toEqual([id, true]);
  });

  it("leaves a model that can chat alone, every built-in vendor's default among them", () => {
    for (const id of [
      ...Object.values(VENDOR_PROFILES).map((profile) => profile.defaultModel),
      "gpt-4o-audio-preview",
      "gemini-2.5-flash-image",
      "qwen2.5-vl-72b-instruct",
      "meta-llama/Llama-Guard-4-12B",
      "acme-voice-chat",
      "diffusion-chat",
    ])
      expect([id, plainlyNotChatModel(id)]).toEqual([id, false]);
  });

  it("keeps the first one listed that can chat, and the first one listed when none can", () => {
    expect(defaultListedModel(["zeta-chat", "openai/gpt-4o"])).toBe("zeta-chat");
    expect(defaultListedModel(["tts-1", "zeta-chat", "alpha-chat"])).toBe("zeta-chat");
    expect(defaultListedModel(["tts-1", "whisper-1"])).toBe("tts-1");
    expect(defaultListedModel([])).toBeUndefined();
  });
});
