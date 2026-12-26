import { describe, expect, it } from "vitest";
import { modelsForVendor } from "./model-catalog.js";
import { resolveTypedModelTarget } from "./model-query.js";
import type { TuiModelOption } from "./types.js";

const OPTIONS: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  { vendor: "openrouter", label: "OpenRouter", defaultModel: "anthropic/claude-sonnet-4", configured: true, via: "env" },
];
const CATALOG: Record<string, readonly string[]> = {
  anthropic: ["claude-opus-4-8", "claude-sonnet-4-6"],
  openai: ["gpt-5.5", "gpt-5.5-mini"],
  openrouter: ["anthropic/claude-sonnet-4", "gpt-5.5-mini"],
};
const models = (option: TuiModelOption) => CATALOG[option.vendor] ?? [];

describe("resolveTypedModelTarget", () => {
  it.each(["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.5"])(
    "switches a ChatGPT sign-in to %s, which its list no longer offers",
    (modelId) => {
      const signIn = { vendor: "openai", label: "OpenAI", defaultModel: "gpt-6-luna", configured: true, via: "connect" } as const;
      expect(modelsForVendor("openai", "gpt-6-luna", "oauth")).not.toContain(modelId);
      expect(
        resolveTypedModelTarget(modelId, [{ ...signIn, authMode: "oauth" }], undefined, "openai"),
      ).toEqual({ kind: "switch", vendor: "openai", modelId });
    },
  );

  it("bare /model opens the picker", () => {
    expect(resolveTypedModelTarget(undefined, OPTIONS, models)).toEqual({ kind: "picker" });
    expect(resolveTypedModelTarget("   ", OPTIONS, models)).toEqual({ kind: "picker" });
  });

  it("a vendor name switches to its default model", () => {
    expect(resolveTypedModelTarget("OpenAI", OPTIONS, models)).toEqual({ kind: "switch", vendor: "openai" });
  });

  it("vendor + id is the custom-id path: the id passes through even when the catalog does not list it", () => {
    expect(resolveTypedModelTarget("anthropic claude-next-preview", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-next-preview" });
    expect(resolveTypedModelTarget("openrouter meta-llama/llama-4", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "meta-llama/llama-4" });
  });

  it("a known model id switches to the vendor that lists it (a configured vendor wins a tie)", () => {
    expect(resolveTypedModelTarget("claude-sonnet-4-6", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-4-6" });
    // Listed by openai (not configured) and openrouter (configured): the configured one wins.
    expect(resolveTypedModelTarget("GPT-5.5-MINI", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "gpt-5.5-mini" });
  });

  it("an id the OpenAI key and a ChatGPT sign-in both list goes to the key when nobody knows where the chat was", () => {
    const rows: readonly TuiModelOption[] = [
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
      { vendor: "openai-chatgpt", label: "ChatGPT", defaultModel: "gpt-5.5", configured: true, via: "connect" },
      { vendor: "google", label: "Google", defaultModel: "gemini-3-pro", configured: true, via: "env" },
    ];
    const vendor = (active: string, all = rows) => {
      const target = resolveTypedModelTarget("gpt-5.5", all, () => [], active);
      return target.kind === "switch" ? target.vendor : target.kind;
    };
    // A resumed chat may have been on the key, and the sign-in may be an old one: it is not taken unasked.
    expect(vendor("google")).toBe("openai");
    expect(vendor("openai")).toBe("openai");
    expect(vendor("openai-chatgpt")).toBe("openai-chatgpt");
    expect(vendor("google", rows.map((row) => ({ ...row, configured: row.vendor !== "openai" })))).toBe("openai-chatgpt");
  });

  it("an id alone goes back to the provider this chat used last, before any other that serves it", () => {
    const rows: readonly TuiModelOption[] = [
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
      { vendor: "openai-chatgpt", label: "ChatGPT", defaultModel: "gpt-5.5", configured: true, via: "connect" },
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-5-5", configured: true, via: "env" },
      { vendor: "claude-code", label: "Claude Code", defaultModel: "claude-opus-5-5", configured: false, via: "local" },
      { vendor: "github-copilot", label: "Copilot", defaultModel: "gpt-4o", configured: true, via: "connect" },
      { vendor: "google", label: "Google", defaultModel: "gemini-3-pro", configured: true, via: "env" },
    ];
    const back = (typed: string, ...was: readonly (readonly [vendor: string, model: string])[]) => {
      const used = [...was, ["google", "gemini-3-pro"] as const].map(([vendor, model]) => ({ vendor, model }));
      const target = resolveTypedModelTarget(typed, rows, (row) => row.vendor === "openai" ? ["gpt-4.1"] : [], "google", undefined, used);
      return target.kind === "switch" ? target.vendor : target.kind;
    };
    const key = ["openai", "gpt-5.5"] as const, account = ["openai-chatgpt", "gpt-5.5"] as const;
    expect(back("gpt-5.5", key)).toBe("openai");
    expect(back("gpt-5.5", account)).toBe("openai-chatgpt");
    expect(back("gpt-5.5", account, key)).toBe("openai");
    expect(back("gpt-5.5", key, account)).toBe("openai-chatgpt");
    expect(back("gpt-5.5")).toBe("openai");
    // A subscription does not turn into the paid key either: not for its own list, not for an id only this chat asked it for.
    expect(back("claude-opus-5-5", ["claude-code", "claude-opus-5-5"])).toBe("claude-code");
    expect(back("GPT-4.1", ["github-copilot", "gpt-4.1"])).toBe("github-copilot");
    expect(back("gpt-4.1")).toBe("openai");
  });

  it("an id with a maker's name goes back to the provider this chat asked for exactly that id, not to the maker's paid key", () => {
    const row = (vendor: string, defaultModel: string): TuiModelOption => ({ vendor, label: vendor, defaultModel, configured: true, via: "env" });
    const rows = [row("openai", "gpt-5.5"), row("openai-chatgpt", "gpt-5.5"), row("anthropic", "claude-opus-5-5"), row("openrouter", "openai/gpt-4o-mini"), row("groq", "openai/gpt-oss-120b")];
    const to = (typed: string, active: string, ...was: readonly (readonly [vendor: string, model: string])[]) => {
      const used = [...was, [active, "asked-last"] as const].map(([vendor, model]) => ({ vendor, model }));
      const target = resolveTypedModelTarget(typed, rows, () => [], active, undefined, used);
      return target.kind === "switch" ? `${target.vendor} ${target.modelId}` : target.kind;
    };
    for (const asked of ["openai/gpt-4o", "openrouter/openai/gpt-4o", "openrouter:openai/gpt-4o"])
      expect(to("openai/gpt-4o", "anthropic", ["openrouter", asked]), asked).toBe("openrouter openai/gpt-4o");
    expect(to("openai/gpt-oss-120b", "anthropic", ["groq", "openai/gpt-oss-120b"])).toBe("groq openai/gpt-oss-120b");
    // Another id, and a chat that is with the maker itself: the maker. One that did not leave the other provider stays there.
    expect(to("openai/gpt-5.5", "anthropic", ["openrouter", "openai/gpt-4o"])).toBe("openai gpt-5.5");
    expect(to("openai/gpt-4o", "openai", ["openrouter", "openai/gpt-4o"])).toBe("openai gpt-4o");
    expect(to("openai/gpt-4o", "openai-chatgpt", ["openrouter", "openai/gpt-4o"])).toBe("openai gpt-4o");
    expect(to("openai/gpt-4o", "openrouter", ["openrouter", "openai/gpt-4o"])).toBe("openrouter openai/gpt-4o");
    expect(to("openai/gpt-4o", "anthropic")).toBe("openai gpt-4o");
    // A provider of the person's own whose id only starts like the maker's is another provider.
    expect(to("openai/gpt-4o", "anthropic", ["openai-proxy", "openai/gpt-4o"])).toBe("openai-proxy openai/gpt-4o");
  });

  it("GitHub Copilot keeps the models it serves, listed for it or not, and gets them back", () => {
    const rows: readonly TuiModelOption[] = [
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
      { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-5-5", configured: true, via: "env" },
      { vendor: "github-copilot", label: "Copilot", defaultModel: "gpt-4o", configured: true, via: "connect" },
      { vendor: "google", label: "Google", defaultModel: "gemini-3-pro", configured: true, via: "env" },
      { vendor: "deepseek", label: "DeepSeek", defaultModel: "deepseek-chat", configured: true, via: "env" },
    ];
    const to = (typed: string, active: string, ...was: readonly string[]) => {
      const used = [...was, active].map((vendor) => ({ vendor, model: "asked-before" }));
      const target = resolveTypedModelTarget(typed, rows, () => [], active, undefined, used);
      return target.kind === "switch" ? `${target.vendor} ${target.modelId}` : target.kind;
    };
    for (const typed of ["gpt-5.5", "claude-opus-5-5", "GPT-4.1", "claude-sonnet-4.5"]) {
      expect(to(typed, "google", "github-copilot"), typed).toBe(`github-copilot ${typed}`);
      expect(to(typed, "github-copilot"), typed).toBe(`github-copilot ${typed}`);
    }
    for (const typed of ["o3", "o4-mini", "gemini-2.5-pro", "grok-4.3"]) {
      expect(to(typed, "deepseek", "github-copilot"), typed).toBe(`github-copilot ${typed}`);
      expect(to(typed, "github-copilot"), typed).toBe(`github-copilot ${typed}`);
    }
    // The other sign-ins of a maker keep that maker's ids too.
    expect(to("gpt-4.1", "openai-chatgpt", "github-copilot")).toBe("picker");
    expect(to("claude-sonnet-4.5", "claude-code", "github-copilot")).toBe("picker");
    expect(to("grok-4.3", "xai", "github-copilot")).toBe("picker");
    // Not for a model of the provider in use, one Copilot does not serve, a provider named since then, or a chat that was never there.
    expect(to("gemini-new", "google", "github-copilot")).toBe("picker");
    expect(to("claude-new", "anthropic", "github-copilot")).toBe("picker");
    expect(to("deepseek-chat", "github-copilot")).toBe("deepseek deepseek-chat");
    expect(to("gpt-5.5", "google", "github-copilot", "openai")).toBe("openai gpt-5.5");
    expect(to("gpt-5.5", "google")).toBe("openai gpt-5.5");
    expect(to("gpt-4.1", "google")).toBe("picker");
    // On Copilot with `/model auto`, when nothing is written down.
    expect(resolveTypedModelTarget("gpt-5.5", rows, () => [], "github-copilot")).toEqual({ kind: "switch", vendor: "github-copilot", modelId: "gpt-5.5" });
  });

  it("a provider that may serve any id is not left for GitHub Copilot when nobody lists the id", () => {
    const row = (vendor: string, defaultModel: string): TuiModelOption => ({ vendor, label: vendor, defaultModel, configured: true, via: "connect" });
    const rows = [row("github-copilot", "gpt-4o"), row("openai", "gpt-5.5"), row("azure", "azure-deployment"), row("vertex", "gemini-3-pro"), row("my-server", "small"), row("ollama", "llama3")];
    const to = (typed: string, active: string) => {
      const used = ["github-copilot", active].map((vendor) => ({ vendor, model: "asked-before" }));
      const target = resolveTypedModelTarget(typed, rows, () => [], active, undefined, used);
      return target.kind === "switch" ? target.vendor : target.kind;
    };
    for (const active of ["azure", "vertex", "my-server", "ollama"]) {
      expect(to("gpt-my-own", active), active).toBe("picker");
      expect(to("claude-my-own", active), active).toBe("picker");
      // An id the OpenAI key lists leaves this provider anyway: back to the sign-in, not to the paid key.
      expect(to("gpt-5.5", active), active).toBe("github-copilot");
    }
  });

  it("anything else opens the picker and says how to type a custom id", () => {
    const target = resolveTypedModelTarget("clause-opus", OPTIONS, models);
    expect(target.kind).toBe("picker");
    expect(target.kind === "picker" ? target.note : "").toContain("/model <vendor> <id>");
  });

  // Lead ruling 243: a one-token shorthand switches the way line mode's `/model <name>` does, through the same
  // alias table (connect/model-aliases.ts) for the ACTIVE vendor. At 5761599db each of these opened the picker.
  it("a shorthand of the active vendor switches that vendor to the id it names", () => {
    expect(resolveTypedModelTarget("fable", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-fable-5-2" });
    expect(resolveTypedModelTarget("  FABLE ", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-fable-5-2" });
    expect(resolveTypedModelTarget("opus", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-opus-5-6" });
    expect(resolveTypedModelTarget("gpt5", OPTIONS, models, "openai"))
      .toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.5" });
  });

  it("a name that is neither a listed id nor the active vendor's shorthand still opens the picker with a note", () => {
    for (const [query, active] of [["fabel", "anthropic"], ["fable", "openai"], ["fable", undefined], ["fable", "openrouter"]] as const) {
      const target = resolveTypedModelTarget(query, OPTIONS, models, active);
      expect(target.kind, `${query} on ${String(active)}`).toBe("picker");
      expect(target.kind === "picker" ? target.note : "").toContain(`"${query}" isn't a known model`);
    }
  });

  it("a listed id, a vendor name and the two-token form keep their rules when a vendor is active", () => {
    expect(resolveTypedModelTarget("GPT-5.5-MINI", OPTIONS, models, "anthropic"))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "gpt-5.5-mini" });
    expect(resolveTypedModelTarget("openai", OPTIONS, models, "anthropic")).toEqual({ kind: "switch", vendor: "openai" });
    expect(resolveTypedModelTarget("anthropic fable", OPTIONS, models, "openai"))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "fable" });
    // `gpt-4o` is also an openai shorthand; a configured vendor that lists it keeps the listed-id rule.
    const withGpt4o = (option: TuiModelOption) => (option.vendor === "openrouter" ? ["gpt-4o"] : CATALOG[option.vendor] ?? []);
    expect(resolveTypedModelTarget("gpt-4o", OPTIONS, withGpt4o, "openai"))
      .toEqual({ kind: "switch", vendor: "openrouter", modelId: "gpt-4o" });
  });

  // A custom provider's list can be incomplete, and it is the one a person means by a bare name. The name used to
  // resolve to any vendor whose catalog listed it, and that vendor's key field opened over the chat.
  const CUSTOM: readonly TuiModelOption[] = [
    { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
    { vendor: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-5.5", configured: false, via: "none" },
    { vendor: "ollama", label: "Ollama (local)", defaultModel: "llama3.3", configured: false, via: "local" },
    { vendor: "acme", label: "Acme proxy", defaultModel: "acme-large", configured: true, via: "connect" },
  ];
  const customModels = (option: TuiModelOption): readonly string[] => ({
    openai: ["gpt-5.5", "gpt-5.5-mini"], openrouter: ["openai/gpt-5.5", "openai/gpt-5.5-mini"], ollama: ["llama3.3"], acme: ["acme-large"],
  } as Record<string, readonly string[]>)[option.vendor] ?? [];

  it("`openai/<model>` means the provider openai, although OpenRouter lists the same id", () => {
    const both: readonly TuiModelOption[] = [
      { vendor: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-5.6-terra", configured: false, via: "none" },
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: false, via: "none" },
    ];
    const lists = (option: TuiModelOption): readonly string[] => [option.defaultModel];
    expect(resolveTypedModelTarget("openai/gpt-5.6-terra", both, lists)).toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.6-terra" });
    const connected = both.map((option) => (option.vendor === "openrouter" ? { ...option, configured: true } : option));
    expect(resolveTypedModelTarget("openai/gpt-5.6-terra", connected, lists)).toEqual({ kind: "switch", vendor: "openrouter", modelId: "openai/gpt-5.6-terra" });
  });

  it.each([["acme"], [undefined]])("a bare id only a vendor with no key lists asks which provider is meant (active: %s)", (active) => {
    const target = resolveTypedModelTarget("gpt-5.5-mini", CUSTOM, customModels, active);
    expect(target.kind).toBe("picker");
    const note = target.kind === "picker" ? target.note ?? "" : "";
    expect(note).toContain("Acme proxy does not list \"gpt-5.5-mini\"");
    expect(note).toContain("/model acme gpt-5.5-mini");
    expect(note).toContain("/model openai gpt-5.5-mini");
    expect(note).toContain("OpenAI lists it but is not connected");
  });

  it("a bare id still finds the provider in use, a running or keyless local server, and, with nothing connected, the vendor to connect", () => {
    expect(resolveTypedModelTarget("acme-large", CUSTOM, customModels, "acme")).toEqual({ kind: "switch", vendor: "acme", modelId: "acme-large" });
    expect(resolveTypedModelTarget("llama3.3", CUSTOM, customModels, "acme")).toEqual({ kind: "switch", vendor: "ollama", modelId: "llama3.3" });
    const none = CUSTOM.filter((option) => option.vendor !== "acme");
    expect(resolveTypedModelTarget("gpt-5.5-mini", none, customModels)).toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.5-mini" });
  });

  it("BUG-015: supports <vendor>/<model> and <vendor>:<model> syntax", () => {
    expect(resolveTypedModelTarget("anthropic/claude-sonnet-5-5", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-5-5" });
    expect(resolveTypedModelTarget("openai:gpt-5.5-mini", OPTIONS, models))
      .toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.5-mini" });
  });
});

describe("resolveTypedModelTarget — a models.json provider that is not in use", () => {
  const WAITING: readonly TuiModelOption[] = [...OPTIONS, { vendor: "team", label: "team", defaultModel: "t1", configured: false, via: "none", waiting: true }];
  const why = "provider team is not in use: confirm with /trust";
  const notInUse = (vendor: string) => (vendor.toLowerCase() === "team" ? why : undefined);

  it.each(["team", "TEAM", "team t1", "team/t1", "team:t1"])("/model %s gives the reason, listed or not", (typed) => {
    for (const options of [WAITING, OPTIONS])
      expect(resolveTypedModelTarget(typed, options, models, "anthropic", notInUse)).toEqual({ kind: "not-in-use", note: `${why}.` });
  });

  it("is an ordinary provider once it is in use, though the list still says it waits", () => {
    expect(resolveTypedModelTarget("team t1", WAITING, models, "anthropic", () => undefined)).toEqual({ kind: "switch", vendor: "team", modelId: "t1" });
  });

  it("does not stand in the way of a model name with the same text", () => {
    const always = () => why;
    expect(resolveTypedModelTarget("claude-sonnet-4-6", WAITING, models, "openrouter", always)).toEqual({ kind: "switch", vendor: "anthropic", modelId: "claude-sonnet-4-6" });
    expect(resolveTypedModelTarget("fable", OPTIONS, models, "anthropic", always)).toMatchObject({ kind: "switch", vendor: "anthropic" });
    expect(resolveTypedModelTarget("claude-sonnet-4-6 t1", WAITING, models, "openrouter", always)).toEqual({ kind: "not-in-use", note: `${why}.` });
  });

  it("does not stand in the way of a model id another provider lists", () => {
    expect(resolveTypedModelTarget("anthropic/claude-sonnet-4", WAITING, models, "openrouter", notInUse)).toEqual({ kind: "switch", vendor: "openrouter", modelId: "anthropic/claude-sonnet-4" });
    expect(resolveTypedModelTarget("nope", WAITING, models, "anthropic", notInUse)).toMatchObject({ kind: "picker", note: expect.stringContaining("isn't a known model") });
  });
});

describe("resolveTypedModelTarget in a chat on Bedrock", () => {
  const LISTED: readonly TuiModelOption[] = [
    ...OPTIONS,
    { vendor: "bedrock", label: "Amazon Bedrock", defaultModel: "amazon.nova-lite-v1:0", configured: true, via: "env" },
  ];
  it.each([
    "amazon.nova-pro-v1:0", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0", "ai21.jamba-1-5-mini-v1:0",
  ])("%s is a Bedrock model there, and unknown in a chat on another provider", (id) => {
    expect(resolveTypedModelTarget(id, LISTED, models, "bedrock")).toEqual({ kind: "switch", vendor: "bedrock", modelId: id });
    expect(resolveTypedModelTarget(id, OPTIONS, models, "anthropic")).toMatchObject({ kind: "picker" });
  });
  it.each(["clause-opus", "gpt-5.9", "qwen2.5-coder", "nova"])("%s still opens the picker", (name) => {
    expect(resolveTypedModelTarget(name, LISTED, models, "bedrock")).toMatchObject({ kind: "picker" });
  });
  it("a listed id still switches to the provider that lists it", () => {
    expect(resolveTypedModelTarget("claude-sonnet-4-6", LISTED, models, "bedrock")).toMatchObject({ kind: "switch", vendor: "anthropic" });
    expect(resolveTypedModelTarget("bedrock amazon.nova-pro-v1:0", LISTED, models, "anthropic")).toEqual({ kind: "switch", vendor: "bedrock", modelId: "amazon.nova-pro-v1:0" });
  });
});

describe("resolveTypedModelTarget in a chat on a provider that serves many makers", () => {
  const row = (vendor: string, defaultModel: string, configured = true): TuiModelOption =>
    ({ vendor, label: vendor, defaultModel, configured, via: configured ? "env" : "none" });
  const LISTED: readonly TuiModelOption[] = [
    row("anthropic", "claude-opus-4-8"), row("openai", "gpt-5.5"), row("azure", "gpt-4o", false), row("vertex", "gemini-3", false),
    row("groq", "llama-3"), row("ollama", "llama3.1:8b"), row("claude-code", "claude-opus-4-8"), row("my-server", "stub-large"),
    row("openrouter", "mistralai/mistral-large"), row("gateway", "house-model"),
  ];
  const lists: Record<string, readonly string[]> = {
    openrouter: ["openai/gpt-5.5-mini", "anthropic/claude-sonnet-4.6", "openrouter/auto"],
    groq: ["llama-3", "openai/gpt-oss-120b"],
  };
  const listed = (option: TuiModelOption) => lists[option.vendor] ?? [];
  const go = (name: string, active: string) => {
    const target = resolveTypedModelTarget(name, LISTED, listed, active);
    return target.kind === "switch" ? `${target.vendor} ${target.modelId ?? ""}` : target.kind;
  };

  it.each([
    ["openai/gpt-5.5-mini", "openrouter openai/gpt-5.5-mini"],
    ["OpenAI/GPT-5.5-Mini", "openrouter openai/gpt-5.5-mini"],
    ["openai/gpt-4o", "openrouter openai/gpt-4o"], // not in the list, which has other models of that maker
    ["anthropic/claude-sonnet-4.6:beta", "openrouter anthropic/claude-sonnet-4.6:beta"],
    ["openrouter/auto", "openrouter openrouter/auto"],
    ["openrouter/anthropic/claude-sonnet-4.6", "openrouter anthropic/claude-sonnet-4.6"],
    ["azure/gpt-4o", "azure gpt-4o"], // no maker there: Azure, which asks for its key
    ["my-server/stub-large", "my-server stub-large"],
    ["ollama/llama3.1:8b", "ollama llama3.1:8b"],
  ])("on OpenRouter, %s goes to %s", (name, where) => expect(go(name, "openrouter")).toBe(where));

  it.each([
    ["openai/gpt-4o", "gateway openai/gpt-4o"],
    ["anthropic/claude-sonnet-4.6", "gateway anthropic/claude-sonnet-4.6"],
    ["azure/gpt-4o", "gateway azure/gpt-4o"],
    ["vertex/gemini-3", "gateway vertex/gemini-3"],
    ["gateway/other-model", "gateway other-model"],
    ["my-server/stub-large", "my-server stub-large"],
    ["ollama/llama3.1:8b", "ollama llama3.1:8b"],
    ["claude-code/claude-opus-4-8", "claude-code claude-opus-4-8"],
  ])("on the gateway, %s goes to %s", (name, where) => expect(go(name, "gateway")).toBe(where));

  it.each(["openrouter", "gateway"])("on %s, a name that says the provider moves the chat", (active) => {
    expect(go("openai:gpt-4o", active)).toBe("openai gpt-4o");
    expect(go("openai gpt-4o", active)).toBe("openai gpt-4o");
    expect(go("anthropic:claude-opus-4-8", active)).toBe("anthropic claude-opus-4-8");
    expect(go("my-server:stub-large", active)).toBe("my-server stub-large");
  });

  it.each(["groq", "openrouter", "together"])("a provider the person added keeps its name on %s, which lists the same text", (active) => {
    const added = [...LISTED, row("together", "t"), row("meta-llama", "own"), row("no-key", "m", false)];
    const same = () => ["meta-llama/llama-4", "no-key/m1"];
    for (const name of ["meta-llama/llama-4", "meta-llama:llama-4"])
      expect(resolveTypedModelTarget(name, added, same, active)).toMatchObject({ vendor: "meta-llama" });
    const others = (option: TuiModelOption) => (option.vendor === "meta-llama" ? [] : same());
    expect(resolveTypedModelTarget("meta-llama/llama-4", added, others, active)).toEqual({ kind: "switch", vendor: "meta-llama", modelId: "llama-4" });
    expect(resolveTypedModelTarget("no-key/m1", added, others, active)).toMatchObject({ kind: "switch", vendor: "no-key" });
    // A name that provider lists itself is kept whole, and so is one typed behind the provider.
    expect(resolveTypedModelTarget("meta-llama/llama-4", added, same, active)).toEqual({ kind: "switch", vendor: "meta-llama", modelId: "meta-llama/llama-4" });
    expect(resolveTypedModelTarget("meta-llama meta-llama/new", added, others, active)).toEqual({ kind: "switch", vendor: "meta-llama", modelId: "meta-llama/new" });
  });

  it.each(["claude", "gemini", "local", "claude-sub"])("a provider the person added as %s is the one its id names before / and :, as before a space", (id) => {
    const added = [...LISTED, row("anthropic", "a"), row("google", "g"), row("claude-code", "c"), row(id, "own")];
    for (const name of [`${id}/m1`, `${id}:m1`, `${id} m1`])
      expect(resolveTypedModelTarget(name, added, () => [], "openrouter")).toEqual({ kind: "switch", vendor: id, modelId: "m1" });
    const omegas = { claude: "anthropic", gemini: "google", local: undefined, "claude-sub": "claude-code" }[id];
    if (omegas !== undefined) expect(resolveTypedModelTarget(`${id}/m1`, added.slice(0, -1), () => [], "groq")).toMatchObject({ vendor: omegas });
  });

  it("on any other provider only a name in its list stays", () => {
    expect(go("openai/gpt-oss-120b", "groq")).toBe("groq openai/gpt-oss-120b");
    expect(go("openai/gpt-4o", "groq")).toBe("openai gpt-4o");
    expect(go("openai/gpt-4o", "anthropic")).toBe("openai gpt-4o");
  });
});
