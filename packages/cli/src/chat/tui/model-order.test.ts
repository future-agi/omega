import { describe, expect, it } from "vitest";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import {
  bestModel,
  canChat,
  compareAt,
  compareNewest,
  familyOf,
  generationOf,
  newestFor,
  orderOverAccounts,
} from "./model-order.js";

describe("generationOf", () => {
  it.each([
    ["gpt-6.3-astra", 6.03],
    ["claude-opus-5-6", 5.06],
    ["claude-haiku-4-5-20251001", 4.05],
    ["claude-3-5-sonnet-20241022", 3.05],
    ["openai/gpt-5.5", 5.05],
    ["o4-mini", 4],
    ["llama-3.3-70b-instruct", 3.03],
    ["qwen3:8b", 3],
    ["deepseek-v4", 4],
    ["qwen-72b-chat", 0],
    ["model-99", 0],
    ["mistral-large-2512", 0],
    ["gpt-oss-120b", 0],
  ])("%s is generation %s", (id, generation) => {
    expect(generationOf(id)).toBeCloseTo(generation, 5);
  });
});

describe("canChat", () => {
  it.each([
    "canopylabs/orpheus-v1-english",
    "gpt-image-2.5",
    "grok-imagine-image",
    "text-embedding-3-large",
    "whisper-1",
    "tts-1-hd",
    "gpt-4o-mini-tts",
    "dall-e-3",
    "omni-moderation-latest",
    "rerank-v3.5",
    "gpt-realtime",
    "sora-2",
    "veo-3.1",
    "flux.1-pro",
  ])("leaves out %s", (id) => {
    expect(canChat(id)).toBe(false);
  });
  it.each([
    "gpt-6.3-astra",
    "claude-opus-5-6",
    "gemini-3.5-flash",
    "olive-7b",
    "deliver-1",
    "my-own-model",
    "llama-3.2-90b-vision-instruct",
    "kimi-k2.5",
  ])("keeps %s, which can chat or says nothing", (id) => {
    expect(canChat(id)).toBe(true);
  });
});

describe("the order of a list", () => {
  it("groups the families, the newest of each first, the small one behind the large one, unknown names last", () => {
    const given = [
      "zebra-2",
      "gpt-5.5",
      "claude-haiku-5-6",
      "acme-1",
      "gemini-3.5-flash",
      "gemini-3.5-pro",
      "gpt-6.3-mini",
      "claude-sonnet-5-5",
      "gpt-6.3",
      "acme-2",
      "claude-opus-5-6",
    ];
    expect([...given].sort(compareNewest)).toEqual([
      "claude-opus-5-6",
      "claude-haiku-5-6",
      "claude-sonnet-5-5",
      "gpt-6.3",
      "gpt-6.3-mini",
      "gpt-5.5",
      "gemini-3.5-pro",
      "gemini-3.5-flash",
      "acme-2",
      "acme-1",
      "zebra-2",
    ]);
  });
  it("puts the maker before a company that passes the model on", () => {
    expect(["anthropic/claude-opus-5.6", "claude-opus-5-6"].sort(compareNewest)).toEqual([
      "claude-opus-5-6",
      "anthropic/claude-opus-5.6",
    ]);
  });
  it("puts the own family of a company first in its list", () => {
    expect(
      ["deepseek-v4", "mistral-large-4", "claude-opus-5-6"].sort(compareAt("mistral")),
    ).toEqual(["mistral-large-4", "claude-opus-5-6", "deepseek-v4"]);
  });
  it("finds the family behind the name of a company", () => {
    expect(familyOf("anthropic/claude-opus-5-6")).toBe("claude");
    expect(familyOf("meta-llama/Llama-3.3-70B-Instruct")).toBe("llama");
  });
});

describe("bestModel", () => {
  it("takes the one that Omega takes by itself, then one of a well known company, then the first that can chat", () => {
    const openai = VENDOR_PROFILES.openai.defaultModel;
    expect(bestModel(["b", "mine", openai], "mine")).toBe("mine");
    expect(bestModel(["b", openai])).toBe(openai);
    expect(bestModel(["b", openai, "gpt-19.1"])).toBe("gpt-19.1"); // the company has a newer one of the same family
    expect(bestModel(["gpt-image-2.5", "gpt-3.5", "gpt-4.1"], "not-there")).toBe("gpt-4.1");
    expect(bestModel(["whisper-1"])).toBe("whisper-1");
    expect(bestModel([])).toBeUndefined();
  });
});

describe("the model that a key begins with", () => {
  it("is the newest of the company's own family that its list has, not the one that Omega knew", () => {
    expect(
      newestFor(["gpt-4o", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.3-astra-mini"], "gpt-6.2-sol"),
    ).toBe("gpt-6.3-astra");
    expect(newestFor(["gpt-4o", "gpt-5.5"], "gpt-6.2-sol")).toBe("gpt-5.5");
    expect(newestFor(["gpt-4o", "whisper-1"], "gpt-6.2-sol")).toBe("gpt-4o");
  });

  it("stays the known one where nothing newer is there, and is none where the list has none of the family", () => {
    expect(newestFor(["gpt-6.2-codex", "gpt-6.2-sol", "claude-opus-7"], "gpt-6.2-sol")).toBe(
      "gpt-6.2-sol",
    );
    expect(newestFor(["llama-3.3-70b", "gpt-image-9"], "gpt-6.2-sol")).toBeUndefined();
    expect(newestFor([], "gpt-6.2-sol")).toBeUndefined();
  });
});

describe("a key of Google", () => {
  const FREE = "gemini-3.5-flash-lite";
  const list = ["gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash", FREE];

  it("begins with the model of the free plan, though the list has newer ones, which that plan refuses", () => {
    expect(newestFor(list, FREE)).toBe(FREE);
    expect(newestFor(["gemini-4-hydrogen", "gemini-3.8-flash"], FREE)).toBe("gemini-4-hydrogen");
  });

  it("a service of one's own that has the same models is not Google", () => {
    expect(bestModel(["gemini-3.8-flash", FREE, "llama-3.3-70b"])).toBe("gemini-3.8-flash");
  });
});

describe("the order over all accounts", () => {
  const own = (vendor: string, ...ids: string[]) => ids.map((id) => ({ vendor, id, isEnding: id === "gpt-4o" }));
  const models = [...own("shop", "gpt-5.5", "claude-sonnet-5-5", "claude-opus-5-6", "grok-4.7"), ...own("openai", "gpt-4o", "gpt-5.5", "gpt-6.3-astra", "gpt-6.2-sol")];
  const sorted = (inUse: string, used: readonly string[] = []) =>
    [...models]
      .sort(orderOverAccounts(models, { isInUse: ({ vendor, id }) => `${vendor}:${id}` === inUse, used, standards: new Map([["shop", "claude-opus-5-6"], ["openai", "gpt-6.2-sol"]]) }))
      .map(({ vendor, id }) => `${vendor}:${id}`);

  it("begins with the one in use and the ones used before, the latest first", () => {
    expect(sorted("shop:grok-4.7", ["shop:grok-4.7", "openai:gpt-5.5", "shop:gpt-5.5"]).slice(0, 3)).toEqual(["shop:grok-4.7", "openai:gpt-5.5", "shop:gpt-5.5"]);
  });

  it("then has the newest one of each account, then the rest by family, and what its company ends last", () => {
    expect(sorted("shop:grok-4.7")).toEqual([
      "shop:grok-4.7",
      "shop:claude-opus-5-6",
      "openai:gpt-6.3-astra",
      "shop:claude-sonnet-5-5",
      "openai:gpt-6.2-sol",
      "shop:gpt-5.5",
      "openai:gpt-5.5",
      "openai:gpt-4o",
    ]);
  });
});
