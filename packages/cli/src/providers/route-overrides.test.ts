import { describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import {
  limitsWithOverrides,
  ownEnvValue,
  readRouteOverrides,
  withRouteOverrides,
} from "./route-overrides.js";

const read = (env: Record<string, string>) => {
  const reading = readRouteOverrides(env);
  if (!reading.ok) throw new Error(reading.message);
  return reading;
};
const provider = (own: Partial<ModelProvider> = {}): ModelProvider => ({
  id: "own-route",
  supports: ["text", "image"],
  generate: async () => ({ content: "" }),
  ...own,
});

describe("route overrides from the environment", () => {
  it("reads nothing from an empty environment and leaves the provider alone", () => {
    expect(read({}).overrides).toEqual({});
    const given = provider();
    expect(withRouteOverrides(given, {})).toBe(given);
    expect(given.limits).toBeUndefined();
    expect(given.supports).toEqual(["text", "image"]);
  });

  it("gives an unknown route its window and output limit, on the same object", () => {
    const { overrides } = read({
      OMEGA_CONTEXT_WINDOW: " 65536 ",
      OMEGA_MAX_OUTPUT_TOKENS: "4096",
    });
    const given = provider();
    expect(withRouteOverrides(given, overrides)).toBe(given);
    expect(given.limits).toEqual({
      contextTokens: { value: 65_536, source: "user" },
      outputTokens: { value: 4_096, source: "user" },
    });
  });

  it("replaces a wrong catalogued window, its input share included", () => {
    const declared = {
      contextTokens: { value: 1_000_000, source: "builtin" as const },
      inputTokens: { value: 900_000, source: "builtin" as const },
      outputTokens: { value: 8_192, source: "builtin" as const },
    };
    expect(limitsWithOverrides(declared, { contextTokens: 32_768 })).toEqual({
      contextTokens: { value: 32_768, source: "user" },
      outputTokens: declared.outputTokens,
    });
    expect(limitsWithOverrides(declared, {})).toBe(declared);
  });

  it("only lowers a declared output limit, and off sets none", () => {
    const declared = { outputTokens: { value: 8_192, source: "builtin" as const } };
    expect(limitsWithOverrides(declared, { outputTokens: 1_000 })?.outputTokens?.value).toBe(1_000);
    expect(limitsWithOverrides(declared, { outputTokens: 99_999 })?.outputTokens?.value).toBe(
      8_192,
    );
    for (const value of ["off", "none", "0", "8k"]) {
      expect(read({ OMEGA_MAX_OUTPUT_TOKENS: value }).overrides).toEqual({});
    }
  });

  it("names a window that is no number and does not use it", () => {
    for (const value of ["128k", "-1", "0", "1.5"]) {
      const reading = read({ OMEGA_CONTEXT_WINDOW: value });
      expect(reading.overrides).toEqual({});
      expect(reading.notices.join("")).toContain("OMEGA_CONTEXT_WINDOW is NOT in force");
    }
  });

  it("text takes every other input away; text,image adds images", () => {
    const files = provider({ supports: ["text", "image", "file"] });
    withRouteOverrides(files, read({ OMEGA_INPUT_MODALITIES: "text" }).overrides);
    expect(files.supports).toEqual(["text"]);
    const blind = provider({ supports: ["text"] });
    withRouteOverrides(blind, read({ OMEGA_INPUT_MODALITIES: "Image, TEXT" }).overrides);
    expect(blind.supports).toEqual(["text", "image"]);
  });

  it("refuses a modality list it cannot read", () => {
    for (const value of ["image", "text,sound", "vision", "text image"]) {
      expect(readRouteOverrides({ OMEGA_INPUT_MODALITIES: value }).ok).toBe(false);
    }
    expect(read({ OMEGA_INPUT_MODALITIES: "" }).overrides).toEqual({});
  });

  it.each(["text,,image", "text,", ",text", "text, ,image", "text,image,", ",", " , ", " ", "\t"])(
    "refuses a list with an empty item: %j",
    (value) => {
      const reading = readRouteOverrides({ OMEGA_INPUT_MODALITIES: value });
      expect(reading).toEqual({ ok: false, message: expect.stringContaining("no empty item") });
    },
  );

  it("reads nothing that only Object.prototype answers", () => {
    const planted = {
      OMEGA_INPUT_MODALITIES: "text,image",
      OMEGA_CONTEXT_WINDOW: "4096",
      OMEGA_MAX_OUTPUT_TOKENS: "16",
      contextTokens: 4_096,
      outputTokens: 16,
      images: true,
      limits: { contextTokens: { value: 1, source: "user" } },
    };
    const given = provider({ supports: ["text"] });
    const answers: unknown[] = [];
    try {
      for (const [name, value] of Object.entries(planted)) {
        Object.defineProperty(Object.prototype, name, { value, configurable: true });
      }
      answers.push(readRouteOverrides({}), ownEnvValue({}, "OMEGA_CONTEXT_WINDOW"));
      withRouteOverrides(given, {});
      answers.push(Object.keys(given), limitsWithOverrides(undefined, {}));
      Object.defineProperty(Object.prototype, "OMEGA_INPUT_MODALITIES", {
        value: "vision",
        configurable: true,
      });
      answers.push(readRouteOverrides({}));
    } finally {
      for (const name of Object.keys(planted)) Reflect.deleteProperty(Object.prototype, name);
    }
    const nothing = { ok: true, notices: [], overrides: {} };
    expect(answers).toEqual([
      nothing,
      undefined,
      ["id", "supports", "generate"],
      undefined,
      nothing,
    ]);
    expect(given.supports).toEqual(["text"]);
  });

  it("declares over a getter, as retrying providers have, and says so when it cannot", () => {
    const inner = provider();
    const wrapper = provider();
    Object.defineProperty(wrapper, "supports", { get: () => inner.supports, configurable: true });
    withRouteOverrides(wrapper, { images: false });
    expect(wrapper.supports).toEqual(["text"]);
    expect(inner.supports).toEqual(["text", "image"]);
    expect(() => withRouteOverrides(Object.freeze(provider()), { images: false })).toThrow(
      "supports",
    );
  });
});
