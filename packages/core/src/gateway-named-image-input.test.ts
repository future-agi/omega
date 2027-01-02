import { describe, expect, it } from "vitest";
import { gatewayModel } from "./framework.js";

const media = (env: Record<string, string>) =>
  gatewayModel({
    model: "own-model-1",
    env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "test", ...env },
  }).toolResultMedia;

describe("OMEGA_INPUT_MODALITIES on the gateway", () => {
  it("text,image gives an unknown model the images a tool returns", () => {
    expect(media({})).toBeUndefined();
    expect(media({ OMEGA_INPUT_MODALITIES: "text" })).toBeUndefined();
    expect(media({ OMEGA_INPUT_MODALITIES: "Text, image" })).toEqual(["image"]);
    expect(
      media({ OMEGA_INPUT_MODALITIES: "text,image", OMEGA_TOOL_RESULT_IMAGES: "off" }),
    ).toBeUndefined();
  });

  it.each(["image", "text,,image", "text,image,", ",text,image", "text,image,sound"])(
    "a list nobody can read turns nothing on: %j",
    (value) => expect(media({ OMEGA_INPUT_MODALITIES: value })).toBeUndefined(),
  );

  it("does not take the list from Object.prototype", () => {
    let answer: unknown = "not read";
    try {
      Object.defineProperty(Object.prototype, "OMEGA_INPUT_MODALITIES", {
        value: "text,image",
        configurable: true,
      });
      answer = media({});
    } finally {
      Reflect.deleteProperty(Object.prototype, "OMEGA_INPUT_MODALITIES");
    }
    expect(answer).toBeUndefined();
  });
});
