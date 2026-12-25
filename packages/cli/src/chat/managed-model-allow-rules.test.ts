import { describe, expect, it } from "vitest";
import { canonicalizeModelAlias, modelAliasNames } from "../connect/model-aliases.js";
import {
  checkManagedModelPolicy,
  checkManagedProviderHasPermittedModel,
} from "./managed-settings.js";
import { CHAT_PROVIDER_CATALOG } from "./provider-catalog-data.js";

const RULES =
  "* gpt-* gpt-4o openai:* openai:gpt-4o openai/* openai/gpt-* openai/gpt-4o *:gpt-4o */gpt-4o openrouter:* openrouter/* openrouter:openai/* openrouter/openai/gpt-4o free groq:* deepinfra:* meta-llama:* meta-llama/* together:* together/* moonshotai:* moonshotai/* huggingface:* google:* google/* gemini:* vertex:* anthropic:* anthropic/* xai:* x-ai:* x-ai/* mistral:* ollama:* gateway:* corp:* corp/* corp:openai/*";

/** A provider, a model, the rules that permit it in 1.9.0 (taken from a run of it), and the rules that do since. */
const TABLE: readonly (readonly [string, string, string, string])[] = [
  [
    "openai",
    "gpt-4o",
    "* gpt-* gpt-4o openai/* openai/gpt-* openai/gpt-4o */gpt-4o",
    "openai:* openai:gpt-4o *:gpt-4o",
  ],
  [
    "openrouter",
    "openai/gpt-4o",
    "* openai/* openai/gpt-* openai/gpt-4o */gpt-4o",
    "openrouter:* openrouter/* openrouter:openai/* openrouter/openai/gpt-4o",
  ],
  ["openrouter", "openrouter/free", "* openrouter/*", "openrouter:* free"],
  ["openrouter", "x-ai/grok-4", "* x-ai/*", "openrouter:* openrouter/*"],
  ["openrouter", "meta-llama/llama-3.3-70b", "* meta-llama/*", "openrouter:* openrouter/*"],
  ["openrouter", "moonshotai/kimi-k2", "* moonshotai/*", "openrouter:* openrouter/*"],
  ["groq", "openai/gpt-oss-20b", "* openai/* openai/gpt-*", "groq:*"],
  ["deepinfra", "openai/gpt-oss-120b", "* openai/* openai/gpt-*", "deepinfra:*"],
  ["together", "meta-llama/Llama-3.3-70B", "* meta-llama/*", "together:* together/*"],
  ["huggingface", "moonshotai/Kimi-K2", "* moonshotai/*", "huggingface:*"],
  ["moonshotai", "kimi-k2", "* moonshotai/*", "moonshotai:*"],
  ["google", "gemini-3.5-flash", "* google/*", "google:*"],
  ["vertex", "gemini-3.5-flash", "*", "vertex:*"],
  ["vertex", "google/gemini-3.5-flash", "* google/*", "vertex:*"],
  ["anthropic", "claude-opus-5-5", "* anthropic/*", "anthropic:*"],
  ["xai", "grok-4", "*", "xai:*"],
  ["ollama", "mistral:7b", "* mistral:*", "ollama:*"],
  ["ollama", "openai/gpt-oss-20b", "* openai/* openai/gpt-*", "ollama:*"],
  ["gateway", "openai/gpt-4o", "* openai/* openai/gpt-* openai/gpt-4o */gpt-4o", "gateway:*"],
  ["gateway", "gpt-4o", "* gpt-* gpt-4o */gpt-4o", "*:gpt-4o gateway:*"],
  [
    "corp",
    "openai/gpt-4o",
    "* openai/* openai/gpt-* openai/gpt-4o */gpt-4o",
    "corp:* corp/* corp:openai/*",
  ],
  ["corp", "gpt-4o", "* gpt-* gpt-4o */gpt-4o corp/*", "*:gpt-4o corp:*"],
];

describe("which models a rule of the admin's model policy is about", () => {
  const allowed = (list: "allowlist" | "denylist", rule: string, model: string, provider: string) =>
    checkManagedModelPolicy({ models: { [list]: [rule] } }, model, provider).allowed;

  it.each(TABLE)("%s, %s", (provider, model, before, since) => {
    const permitting = RULES.split(" ").filter((rule) =>
      allowed("allowlist", rule, model, provider),
    );
    expect(permitting.sort()).toEqual(`${before} ${since}`.trim().split(" ").sort());
    // A denylist refuses at least what it refused in 1.9.0.
    for (const rule of before.split(" ")) {
      expect(allowed("denylist", rule, model, provider), rule).toBe(false);
    }
  });

  it("permits with a colon only at the provider it names", () => {
    for (const provider of ["openrouter", "groq", "deepinfra", "gateway", "corp", "ollama"]) {
      for (const rule of ["openai:*", "openai:gpt-4o"]) {
        expect(allowed("allowlist", rule, "openai/gpt-4o", provider), provider).toBe(false);
      }
      expect(allowed("allowlist", `${provider}:openai/*`, "openai/gpt-4o", provider)).toBe(true);
      expect(allowed("allowlist", "openai/*", "openai/gpt-4o", provider), provider).toBe(true);
    }
    expect(allowed("allowlist", "openai:*", "openai/gpt-4o", "openai")).toBe(true);
  });

  it("matches a provider in an allowlist rule only by its own name", () => {
    for (const { backend, aliases } of CHAT_PROVIDER_CATALOG) {
      if (backend === "echo") continue;
      const others = [...aliases];
      if (!backend.includes("-")) others.push(`${backend.slice(0, 1)}-${backend.slice(1)}`);
      for (const asked of [backend, ...aliases]) {
        const model = backend === "claude-code" ? "sonnet" : "m1";
        for (const rule of [`${backend}/*`, `${backend}:*`, `${backend}/${model}`]) {
          expect(allowed("allowlist", rule, model, asked), `${rule} on ${asked}`).toBe(true);
        }
        for (const other of others) {
          for (const rule of [`${other}/*`, `${other}:*`, `${other}/${model}`]) {
            expect(allowed("allowlist", rule, model, asked), `${rule} on ${asked}`).toBe(false);
            expect(
              checkManagedModelPolicy({ models: { allowlist: [rule] } }, model, asked),
            ).toHaveProperty(
              "reason",
              expect.stringContaining(`must name this provider "${backend}"`),
            );
            // A denylist rule reaches the provider by any of its names.
            expect(allowed("denylist", rule, model, asked), `not ${rule} on ${asked}`).toBe(false);
          }
        }
      }
    }
    // A provider the user added goes by the id it was added with.
    expect(allowed("allowlist", "x-ai/*", "m1", "x-ai")).toBe(true);
    expect(allowed("allowlist", "xai/*", "m1", "x-ai")).toBe(false);
    // The model's id as it was typed still counts, as in 1.9.0.
    expect(allowed("allowlist", "gemini/*", "gemini/m1", "google")).toBe(true);
  });

  it("names the provider's own id only when a rule names it in another way", () => {
    for (const rule of ["groq/*", "claude-*", "openai/o1"]) {
      expect(
        checkManagedModelPolicy({ models: { allowlist: [rule] } }, "gpt-4o", "openai"),
      ).toEqual({
        allowed: false,
        reason: `Model "gpt-4o" is not permitted by managed policy (allowed models: ${rule}).`,
      });
    }
  });

  it("lets a provider be connected when a rule permits one of its models", () => {
    const connects = (rule: string, provider: string) =>
      checkManagedProviderHasPermittedModel({ models: { allowlist: [rule] } }, provider).allowed;
    for (const rule of ["google/*", "google:gemini-*", "gemini/*", "gemini-*"]) {
      expect(connects(rule, "google"), rule).toBe(true);
    }
    expect(connects("openai/*", "google")).toBe(false);
  });

  it("permits a Claude Code model by its short name on the allowlist, unless a denylist rule names it", () => {
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    const permits = (picked: string, allowlist: string[], denylist: string[] = []) =>
      checkManagedModelPolicy({ models: { allowlist, denylist } }, picked, "claude-code").allowed;
    for (const rule of ["sonnet", "claude-code/sonnet", "s*", "*"]) {
      expect(permits("sonnet", [rule]), rule).toBe(true);
      for (const name of ["sonnet", full]) {
        for (const denied of [name, `anthropic/${name}`, `anthropic:${name}`]) {
          expect(permits("sonnet", [rule], [denied]), `${rule}, not ${denied}`).toBe(false);
        }
      }
      expect(permits("sonnet", [rule], ["opus", canonicalizeModelAlias("anthropic", "opus")])).toBe(
        true,
      );
    }
    // As in 1.9.0: another short name is not permitted, and neither name on the list stands for the other.
    expect(permits("opus", ["sonnet"])).toBe(false);
    expect(permits(full, ["sonnet"])).toBe(false);
    expect(permits("sonnet", [full])).toBe(false);
    expect(permits(full, [full])).toBe(true);
  });

  it("denies a Claude Code model by its full name when a short name was picked", () => {
    const names = modelAliasNames("anthropic");
    expect(names).toContain("sonnet");
    for (const short of names) {
      const full = canonicalizeModelAlias("anthropic", short);
      for (const picked of [short, `claude-code/${short}`, full]) {
        for (const rule of [
          `claude-code/${full}`,
          `claude-code:${full}`,
          `claude-code:${full.slice(0, -1)}*`,
        ]) {
          expect(allowed("denylist", rule, picked, "claude-code"), `${rule}, ${picked}`).toBe(
            false,
          );
        }
        expect(allowed("denylist", "claude-code:claude-other", picked, "claude-code")).toBe(true);
        expect(allowed("denylist", `claude-code/${full}`, full, "anthropic")).toBe(true);
      }
    }
  });

  it("permits a Claude Code model typed with its provider under a rule for that name, as in 1.9.0", () => {
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    for (const picked of ["claude-code/sonnet", `claude-code/${full}`]) {
      for (const rule of ["claude-code/*", picked, "claude-*", "*"]) {
        expect(allowed("allowlist", rule, picked, "claude-code"), `${rule}, ${picked}`).toBe(true);
        const models = { allowlist: [rule], denylist: [full] };
        expect(checkManagedModelPolicy({ models }, picked, "claude-code").allowed, picked).toBe(
          false,
        );
      }
      expect(allowed("allowlist", "claude-code/opus", picked, "claude-code")).toBe(false);
    }
  });

  it("does not permit the model a short name sends under a rule for another model of that name, as in 1.9.0", () => {
    for (const [provider, typed, sent] of [
      ["openai", "gpt-5", "gpt-5.5"],
      ["perplexity", "sonar-reasoning", "sonar-reasoning-pro"],
      ["moonshot", "kimi-k2", "kimi-k3.1-pro"],
    ] as const) {
      expect(canonicalizeModelAlias(provider, typed)).toBe(sent);
      const check = (rule: string) =>
        checkManagedModelPolicy({ models: { allowlist: [rule] } }, sent, provider, typed).allowed;
      expect(check(typed), typed).toBe(false);
      expect(check(`${provider}/${typed}`), typed).toBe(false);
      expect(check(sent), typed).toBe(true);
      expect(allowed("allowlist", typed, typed, provider), typed).toBe(true);
    }
  });

  it("denies a vendor at the endpoint a rule names, as in 1.10.0", () => {
    for (const [rules, provider, model] of [
      ["google:* google/* gemini:* gemini/*", "vertex", "gemini-3.5-flash"],
      ["gemini:* gemini/*", "vertex", "google/gemini-3.5-flash"],
      ["moonshot:* moonshot/*", "moonshotai", "kimi-k3.1-pro"],
      ["moonshot:* moonshot/*", "moonshotai-cn", "kimi-k3.1-pro"],
      ["zai:* zai/*", "zhipuai", "glm-5.3"],
      ["zai:* zai/*", "zai-coding-plan", "glm-5.3"],
    ] as const) {
      for (const rule of rules.split(" ")) {
        const at = `${rule}, ${model} at ${provider}`;
        expect(allowed("denylist", rule, model, provider), at).toBe(true);
        const models = { allowlist: [`${provider}:*`], denylist: [rule] };
        expect(checkManagedModelPolicy({ models }, model, provider).allowed, at).toBe(true);
      }
      expect(allowed("denylist", `${provider}:*`, model, provider), provider).toBe(false);
    }
    for (const rule of ["google:*", "google/*"])
      expect(allowed("denylist", rule, "google/gemini-3.5-flash", "vertex"), rule).toBe(false);
    expect(allowed("denylist", "gemini-*", "google/gemini-3.5-flash@global", "vertex")).toBe(false);
  });

  it("does not permit a short name at Claude Code under a rule for a full ID, as in 1.9.0", () => {
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    for (const rule of [full, `anthropic/${full}`, `anthropic:${full}`, "claude-sonnet-*"]) {
      for (const typed of ["sonnet", "Sonnet", "claude-code/sonnet"]) {
        expect(allowed("allowlist", rule, typed, "claude-code"), `${rule}, ${typed}`).toBe(false);
        expect(allowed("denylist", rule, typed, "claude-code"), `${rule}, ${typed}`).toBe(false);
      }
    }
    for (const rule of ["sonnet", "claude-code/*", "claude-code:*", "*"]) {
      expect(allowed("allowlist", rule, "sonnet", "claude-code"), rule).toBe(true);
    }
    // A rule for the vendor is about its own service.
    for (const rule of ["anthropic/*", "anthropic:*"]) {
      expect(allowed("allowlist", rule, "sonnet", "claude-code"), rule).toBe(false);
    }
    expect(allowed("allowlist", full, full, "claude-code")).toBe(true);
  });

  it("refuses every model of a family at Claude Code under a denylist rule for its short name", () => {
    const sonnets = [
      "claude-sonnet-5-5",
      "Claude-Sonnet-4-6[1m]",
      "anthropic/claude-sonnet-4-20250514",
      "claude-code/claude-3-5-sonnet-20241022",
      "us.anthropic.claude-sonnet-4-6-v1:0",
      "claude-sonnet-5-5@20260801",
      "arn:aws:bedrock:us-east-1:1:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0",
    ];
    const others = [
      "claude-opus-5-5",
      "opus",
      "us.anthropic.claude-opus-5-6-v1:0",
      "corp-sonnet-proxy",
    ];
    const spellings = [
      "sonnet",
      "Sonnet",
      "*sonnet",
      "sonnet*",
      "anthropic/sonnet",
      "anthropic:sonnet",
    ];
    for (const rule of [...spellings, "claude-code/sonnet", "claude-code:sonnet"]) {
      for (const id of sonnets)
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
      for (const id of others)
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
    }
    expect(
      checkManagedModelPolicy(
        { models: { denylist: ["*sonnet"] } },
        "claude-sonnet-4-6",
        "claude-code",
      ),
    ).toEqual({
      allowed: false,
      reason:
        'Model "claude-sonnet-4-6" is blocked by managed policy (models.denylist): the rule "*sonnet" covers every Claude model of the family "sonnet". Name a permitted model with `--model`.',
    });
  });

  it("counts a short name with a longer window, and the names whose model Claude Code picks itself", () => {
    for (const rule of ["sonnet", "sonnet*", "claude-code/sonnet"]) {
      for (const id of [
        "sonnet[1m]",
        "Sonnet[1m]",
        "claude-code/sonnet[1m]",
        "anthropic/sonnet[1m]",
      ])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
      for (const id of ["best", "default", "opusplan", "claude-code/opusplan"])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
      for (const id of ["opus[1m]", "haiku", "fable"])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
    }
    // Without a rule about Anthropic's models these names count as before.
    for (const rule of ["s*", "gpt-*"])
      for (const id of ["best", "default", "opusplan", "opus[1m]"])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
  });

  it("keeps a broader pattern, a rule for one model, other providers and the allowlist to what they cover", () => {
    // A pattern that does not write the short name out blocks the short name alone, as in 1.9.0.
    for (const [rule, short] of [
      ["s*", "sonnet"],
      ["son*", "sonnet"],
      ["*onnet", "sonnet"],
      ["o*", "opus"],
      ["anthropic/o*", "opus"],
    ] as const) {
      const full = canonicalizeModelAlias("anthropic", short);
      expect(allowed("denylist", rule, short, "claude-code"), rule).toBe(false);
      for (const id of [full, `${full}[1m]`, `us.anthropic.${full}-v1:0`])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
    }
    for (const rule of ["claude-sonnet-4-6", "openai/sonnet"])
      expect(allowed("denylist", rule, "claude-sonnet-4-5", "claude-code"), rule).toBe(true);
    expect(allowed("denylist", "sonnet", "claude-sonnet-4-6", "anthropic")).toBe(true);
    for (const rule of ["sonnet", "anthropic/sonnet", "claude-code/sonnet"])
      expect(allowed("allowlist", rule, "claude-sonnet-4-6", "claude-code"), rule).toBe(false);
    // The denylist wins over an allowlist rule for one model of the family, and the refusal names the rule.
    const pair = { allowlist: ["claude-opus-5-6"], denylist: ["opus"] };
    expect(checkManagedModelPolicy({ models: pair }, "claude-opus-5-6", "claude-code")).toEqual({
      allowed: false,
      reason: expect.stringContaining('the rule "opus" covers'),
    });
  });

  it("refuses a short Claude Code name typed with Anthropic's in front under the rules that refuse it alone", () => {
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    const rules = [`anthropic/${full}`, `anthropic:${full}`, full, `claude-code/${full}`];
    const names = ["anthropic/sonnet", "Anthropic/Sonnet", "anthropic:sonnet"];
    for (const rule of [...rules, "anthropic/*", "sonnet", "claude-code/sonnet"]) {
      expect(allowed("denylist", rule, "sonnet", "claude-code"), rule).toBe(false);
      for (const name of [...names, "claude-code/anthropic/sonnet"])
        expect(allowed("denylist", rule, name, "claude-code"), `${name} ${rule}`).toBe(false);
    }
    expect(allowed("denylist", `claude-code/${full}`, `anthropic/${full}`, "claude-code")).toBe(
      false,
    );
    const others = [canonicalizeModelAlias("anthropic", "opus"), "anthropic/opus", "openai/*"];
    for (const rule of [...others, "openai/sonnet"])
      for (const name of names)
        expect(allowed("denylist", rule, name, "claude-code"), `${name} ${rule}`).toBe(true);
    // An allowlist rule permits what it did before.
    for (const name of names)
      for (const rule of [...rules, "sonnet"])
        expect(allowed("allowlist", rule, name, "claude-code"), `${name} ${rule}`).toBe(false);
    expect(allowed("allowlist", "anthropic/*", "anthropic/sonnet", "claude-code")).toBe(true);
  });

  it("refuses a Claude Code model typed with a context size under the denylist rules that refuse it alone", () => {
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    for (const name of ["sonnet[1m]", "Sonnet[1M]", "anthropic/sonnet[1m]", `${full}[1m]`]) {
      for (const rule of [full, `anthropic/${full}`, `claude-code/${full}`])
        expect(allowed("denylist", rule, name, "claude-code"), `${name} ${rule}`).toBe(false);
      expect(allowed("denylist", "claude-opus-*", name, "claude-code"), name).toBe(true);
      expect(allowed("allowlist", "*", name, "claude-code"), name).toBe(true);
    }
  });

  it("refuses a name whose model Claude Code picks itself when a denylist rule can be about that model", () => {
    for (const name of ["best", "Default", "opusplan", "best[1m]", "claude-code/best"]) {
      for (const rule of ["claude-sonnet-5-6", "anthropic:*", "opus", "*-5-6", "claude*"])
        expect(allowed("denylist", rule, name, "claude-code"), `${name} ${rule}`).toBe(false);
      for (const rule of ["openai/*", "gpt-*", "openrouter:*"])
        expect(allowed("denylist", rule, name, "claude-code"), `${name} ${rule}`).toBe(true);
      expect(allowed("denylist", "claude-sonnet-5-6", name, "openrouter"), name).toBe(true);
      expect(allowed("allowlist", "*", name, "claude-code"), name).toBe(true);
    }
    const models = { denylist: ["claude-sonnet-5-6"] };
    expect(checkManagedModelPolicy({ models }, "best", "claude-code")).toEqual({
      allowed: false,
      reason: expect.stringMatching(/Claude Code picks the model itself.*such as "claude-/u),
    });
  });

  const cloudIds = ["us.anthropic.claude-opus-5-6-v1:0", "anthropic.claude-opus-5-6", "anthropic.claude-opus-5-6-v1:0[1m]", "claude-opus-5-6@20260801"];
  it("permits a typed Bedrock or Vertex AI id at Claude Code under the allowlist rules that permit the model", () => {
    for (const id of cloudIds) {
      for (const rule of ["claude-*", "claude-opus-5-6", "*"]) expect(allowed("allowlist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
      for (const rule of ["claude-sonnet-*", "claude-opus-5-5", "openai/*"]) expect(allowed("allowlist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
    }
    // Names that say nothing about the model.
    for (const id of ["my-opus", "arn:aws:bedrock:us-east-1:1:inference-profile/x", "us.other.claude-opus-5-6"])
      expect(allowed("allowlist", "claude-*", id, "claude-code"), id).toBe(false);
  });

  it("refuses a typed Bedrock or Vertex AI id at Claude Code under the denylist rules that refuse the model", () => {
    for (const id of cloudIds) {
      for (const rule of ["claude-*", "claude-opus-5-6", "anthropic/claude-opus-5-6"]) expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
      for (const rule of ["claude-sonnet-*", "claude-opus-5-5", "openai/*"]) expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
    }
  });
});
