import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gatewayModel } from "../framework.js";
import { declaredModelCapabilities, parseModelCapabilities } from "./model-capabilities.js";

const made: string[] = [];
const folder = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-capabilities-"));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const doc = (modalities: unknown): string =>
  JSON.stringify({ version: 1, models: { "acme/one": { input_modalities: modalities } } });

describe("model capabilities file", () => {
  it("reads the entry of exactly the model asked for", () => {
    expect(parseModelCapabilities(doc(["text", "image"]), "acme/one")).toEqual({
      inputModalities: ["text", "image"],
    });
    expect(parseModelCapabilities(doc(["text"]), "acme/ONE")).toBeUndefined();
    expect(parseModelCapabilities(doc(["text"]), "toString")).toBeUndefined();
  });

  it("names the field that is wrong", () => {
    for (const bad of ["image", ["image"], ["text", "smell"], [], 3])
      expect(() => parseModelCapabilities(doc(bad), "acme/one")).toThrow(/input_modalities/);
    expect(() => parseModelCapabilities('{"version":2,"models":{}}', "x")).toThrow(/version/);
    expect(() => parseModelCapabilities('{"models":[]}', "x")).toThrow(/models/);
    expect(() => parseModelCapabilities("[]", "x")).toThrow(/object/);
  });

  it("uses the Omega home, a named file first, and tells a missing named file", () => {
    const home = folder(),
      other = path.join(folder(), "caps.json");
    expect(declaredModelCapabilities({ OMEGA_HOME: home }, "acme/one")).toBeUndefined();
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, "model-capabilities.json"), doc(["text"]));
    writeFileSync(other, doc(["text", "image"]));
    expect(declaredModelCapabilities({ OMEGA_HOME: home }, "acme/one")).toEqual({
      inputModalities: ["text"],
    });
    expect(
      declaredModelCapabilities(
        { OMEGA_HOME: home, OMEGA_MODEL_CAPABILITIES_FILE: other },
        "acme/one",
      ),
    ).toEqual({ inputModalities: ["text", "image"] });
    expect(() =>
      declaredModelCapabilities(
        { OMEGA_HOME: home, OMEGA_MODEL_CAPABILITIES_FILE: `${other}.gone` },
        "acme/one",
      ),
    ).toThrow(/caps\.json\.gone/);
  });

  it("decides in both directions for a gateway model, and an unlisted model keeps the guess from its name", () => {
    const home = folder();
    const images = (model: string, more: Record<string, string> = {}): boolean => {
      const env = { OMEGA_HOME: home, OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", ...more };
      const provider = gatewayModel({ env, model, apiMode: "chat-completions", retry: false });
      return provider.toolResultMedia?.includes("image") === true;
    };
    expect([images("acme/one"), images("deepseek/deepseek-v4-lab")]).toEqual([false, true]);
    const models = {
      "acme/one": { input_modalities: ["text", "image"] },
      "deepseek/deepseek-v4-lab": { input_modalities: ["text"] },
    };
    writeFileSync(
      path.join(home, "model-capabilities.json"),
      JSON.stringify({ version: 1, models }),
    );
    expect([images("acme/one"), images("deepseek/deepseek-v4-lab")]).toEqual([true, false]);
    expect(images("deepseek/deepseek-v4-other")).toBe(true);
    expect(images("acme/one", { OMEGA_TOOL_RESULT_IMAGES: "off" })).toBe(false);
    writeFileSync(path.join(home, "model-capabilities.json"), "{}");
    expect(() => images("acme/one")).toThrow(/model-capabilities\.json is not valid: models/);
  });
});
