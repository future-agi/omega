import { CLAUDE_CODE_DEFAULT_MODEL } from "./claude-code-backend.js";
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
    // Nor for an id typed with a colon. A name that is no provider of Omega, and a local server's tag, are part of the id.
    for (const provider of ["openrouter", "groq", "gateway", "corp"]) {
      expect(allowed("allowlist", "openai:*", "openai:gpt-4o", provider), provider).toBe(false);
      const own = provider === "corp"; // the next test
      expect(allowed("allowlist", "openai:gpt-4o", "openai:gpt-4o", provider), provider).toBe(own);
      for (const rule of ["openai:*", "openai:gpt-4o"]) {
        expect(allowed("denylist", rule, "openai:gpt-4o", provider), provider).toBe(false);
      }
      expect(allowed("allowlist", `${provider}:*`, "openai:gpt-4o", provider), provider).toBe(true);
      expect(allowed("allowlist", "team-a:*", "team-a:fast", provider), provider).toBe(true);
    }
    expect(allowed("allowlist", "mistral:*", "mistral:7b", "ollama")).toBe(true);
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
        for (const name of picked === full ? [full] : [short, full]) {
          for (const rule of [`anthropic/${name}`, `anthropic:${name}`]) {
            expect(allowed("denylist", rule, picked, "claude-code"), `${rule}, ${picked}`).toBe(
              false,
            );
          }
        }
        expect(allowed("denylist", "claude-code:claude-other", picked, "claude-code")).toBe(true);
        expect(allowed("denylist", `claude-code/${full}`, full, "anthropic")).toBe(true);
      }
    }
  });

  it("permits a tag by its whole name at a person's own endpoint, as in 1.9.0", () => {
    const tags = ["mistral:7b", "deepseek:r1", "qwen:7b", "llama3:8b"];
    for (const tag of tags) {
      for (const provider of [
        "corp",
        "vllm",
        "custom",
        "ollama-cloud",
        "openai",
        "ollama",
        "lmstudio",
      ]) {
        expect(allowed("allowlist", tag, tag, provider), `${tag}, ${provider}`).toBe(true);
        expect(allowed("denylist", tag, tag, provider), `${tag}, ${provider}`).toBe(false);
        expect(allowed("allowlist", `${provider}:*`, tag, provider), `${tag}, ${provider}`).toBe(
          true,
        );
        expect(allowed("allowlist", "mistral:8x7b", tag, provider), `${tag}, ${provider}`).toBe(
          false,
        );
      }
    }
    for (const provider of ["openrouter", "huggingface", "groq", "gateway", "future-agi"]) {
      expect(allowed("allowlist", "mistral:7b", "mistral:7b", provider), provider).toBe(false);
    }
    // With a star the rule is about the vendor, except on a local server.
    for (const provider of ["corp", "vllm", "openai"]) {
      expect(allowed("allowlist", "mistral:*", "mistral:7b", provider), provider).toBe(false);
    }
    expect(allowed("allowlist", "openai:*", "openai:gpt-5", "openai-chatgpt")).toBe(true);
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

  it("permits Claude Code's default model under a rule for Claude Code", () => {
    const model = CLAUDE_CODE_DEFAULT_MODEL;
    for (const rule of ["claude-code/*", "claude-code:*", `claude-code/${model}`]) {
      expect(allowed("allowlist", rule, model, "claude-code"), rule).toBe(true);
      expect(allowed("denylist", rule, model, "claude-code"), rule).toBe(false);
    }
    const models = { allowlist: ["claude-code/*"], denylist: [`anthropic/${model}`] };
    expect(checkManagedModelPolicy({ models }, model, "claude-code").allowed).toBe(false);
    for (const rule of ["claude-code/sonnet", "openai/*", "openrouter:*"]) {
      expect(allowed("allowlist", rule, model, "claude-code"), rule).toBe(false);
    }
    expect(allowed("allowlist", "claude-code/*", model, "anthropic")).toBe(false);
    expect(allowed("allowlist", "claude-code/*", `anthropic/${model}`, "claude-code")).toBe(false);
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

  it("reads the short names of Claude Code's models under the denylist rules", () => {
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

  it("reads a context size in the name of a Claude Code model under the denylist rules", () => {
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

  const cloudIds = [
    "us.anthropic.claude-opus-5-6-v1:0",
    "anthropic.claude-opus-5-6",
    "anthropic.claude-opus-5-6-v1:0[1m]",
    "claude-opus-5-6@20260801",
  ];
  it("reads the Bedrock and Vertex AI ids of Claude Code's models under the allowlist rules", () => {
    for (const id of cloudIds) {
      for (const rule of ["claude-*", "claude-opus-5-6", "*"])
        expect(allowed("allowlist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
      for (const rule of ["claude-sonnet-*", "claude-opus-5-5", "openai/*"])
        expect(allowed("allowlist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
    }
    // Names that say nothing about the model.
    for (const id of [
      "my-opus",
      "arn:aws:bedrock:us-east-1:1:inference-profile/x",
      "us.other.claude-opus-5-6",
    ])
      expect(allowed("allowlist", "claude-*", id, "claude-code"), id).toBe(false);
  });

  it("reads the Bedrock and Vertex AI ids of Claude Code's models under the denylist rules", () => {
    for (const id of cloudIds) {
      for (const rule of ["claude-*", "claude-opus-5-6", "anthropic/claude-opus-5-6"])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
      for (const rule of ["claude-sonnet-*", "claude-opus-5-5", "openai/*"])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
    }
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
    for (const rule of [
      "sonnet",
      "Sonnet",
      "*sonnet",
      "sonnet*",
      "anthropic/sonnet",
      "anthropic:sonnet",
      "claude-code/sonnet",
      "claude-code:sonnet",
    ]) {
      for (const id of sonnets)
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(false);
      for (const id of [
        "claude-opus-5-5",
        "opus",
        "us.anthropic.claude-opus-5-6-v1:0",
        "corp-sonnet-proxy",
      ])
        expect(allowed("denylist", rule, id, "claude-code"), `${id} ${rule}`).toBe(true);
    }
    // A pattern that does not write the short name out does what it did in 1.9.0: it blocks the short name alone.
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
    expect(allowed("denylist", "o*", "best", "claude-code")).toBe(true);
    // The denylist wins over an allowlist rule for one model of the family, and the refusal names the rule.
    const pair = { allowlist: ["claude-opus-5-6"], denylist: ["opus"] };
    expect(checkManagedModelPolicy({ models: pair }, "claude-opus-5-6", "claude-code")).toEqual({
      allowed: false,
      reason: expect.stringContaining('the rule "opus" covers'),
    });
    // A rule for one model is not about its family, and other providers and the allowlist read a short name as before.
    for (const rule of ["claude-sonnet-4-6", "*-5-5", "openai/sonnet"])
      expect(allowed("denylist", rule, "claude-sonnet-5-6", "claude-code"), rule).toBe(true);
    expect(allowed("denylist", "sonnet", "claude-sonnet-4-6", "anthropic")).toBe(true);
    for (const rule of ["sonnet", "anthropic/sonnet", "claude-code/sonnet"])
      expect(allowed("allowlist", rule, "claude-sonnet-4-6", "claude-code"), rule).toBe(false);
    expect(
      checkManagedModelPolicy(
        { models: { denylist: ["*sonnet"] } },
        "claude-sonnet-5-5",
        "claude-code",
      ),
    ).toEqual({
      allowed: false,
      reason:
        'Model "claude-sonnet-5-5" is blocked by managed policy (models.denylist): the rule "*sonnet" covers every Claude model of the family "sonnet".',
    });
  });

  it("permits every Claude model at Claude Code under an allowlist rule for all of Claude Code, and nothing else more", () => {
    const claudes = [
      "sonnet",
      "Opus",
      "haiku",
      "fable",
      "sonnet[1m]",
      "claude-sonnet-5-5",
      "claude-opus-5-6[1m]",
      "claude-3-5-sonnet-20241022",
      "claude-nova-9",
      "claude-code/claude-opus-4-1",
      "claude-code:claude-opus-4-1",
      "us.anthropic.claude-sonnet-4-6-v1:0",
      "claude-sonnet-5-5@20260801",
    ];
    const others = [
      "gpt-5.5",
      "openai/gpt-5.5",
      "anthropic/claude-opus-4-1",
      "acme/claude-sonnet-5-5",
      "corp-sonnet",
      "claude",
      "claude-code",
      "",
    ];
    const check = (models: object, name: string, provider = "claude-code") =>
      checkManagedModelPolicy({ models }, name, provider).allowed;
    for (const all of ["claude-code:*", "claude-code/*", " Claude-Code/* "]) {
      for (const name of claudes)
        expect(check({ allowlist: [all] }, name), `${name} ${all}`).toBe(true);
      for (const name of others)
        expect(check({ allowlist: [all] }, name), `${name} ${all}`).toBe(false);
      // The denylist wins, for one model and for a family.
      for (const [rule, denied] of [
        ["claude-sonnet-5-5", "claude-sonnet-5-5"],
        ["sonnet", "claude-sonnet-4-6"],
        ["sonnet", "sonnet"],
        ["claude-code/*", "claude-opus-5-6"],
      ] as const)
        expect(
          check({ allowlist: [all], denylist: [rule] }, denied),
          `${denied} ${all} without ${rule}`,
        ).toBe(false);
      expect(check({ allowlist: [all], denylist: ["sonnet"] }, "claude-opus-4-1"), all).toBe(true);
      for (const provider of ["anthropic", "openrouter", "bedrock"])
        expect(check({ allowlist: [all] }, "claude-opus-4-1", provider), provider).toBe(false);
    }
    // Rules for a part, for one model or without the provider stay as they are.
    for (const rule of [
      "claude-code:opus*",
      "claude-code/opus",
      "claude-code/claude-opus-5-6",
      "claude-code",
      "claude-code*",
      "opus",
    ])
      expect(check({ allowlist: [rule] }, "claude-opus-4-1"), rule).toBe(false);
  });
});

describe("an allow rule and a provider the person added", () => {
  /** Every other name of a backend of Omega, and ids that differ from one only by a hyphen or name another endpoint. */
  const SHARED: readonly (readonly [string, string])[] = [
    ...CHAT_PROVIDER_CATALOG.flatMap(({ backend, aliases }) =>
      aliases.map((alias) => [alias, backend] as const),
    ),
    ["x-ai", "xai"],
    ["open-router", "openrouter"],
    ["moonshotai", "moonshot"],
    ["zhipuai", "zai"],
  ];
  const judge = (
    models: { readonly allowlist?: string[]; readonly denylist?: string[] },
    model: string,
    id: string,
    typed?: string,
  ) => checkManagedModelPolicy({ models }, model, id, typed, true).allowed;

  it.each(SHARED)("%s is permitted by its own id, not by a rule for %s", (id, vendor) => {
    for (const rule of [`${vendor}/*`, `${vendor}:*`, `${vendor}/m1`, `${vendor}:m1`]) {
      expect(judge({ allowlist: [rule] }, "m1", id), rule).toBe(false);
      expect(judge({ allowlist: [rule] }, `${id}/m1`, id), rule).toBe(false);
      expect(judge({ denylist: [rule] }, "m1", id), rule).toBe(false);
    }
    for (const rule of [`${id}/*`, `${id}:*`, ` ${id.toUpperCase()}/m1`, "m1", "m*", "*"]) {
      expect(judge({ allowlist: [rule] }, "m1", id), rule).toBe(true);
      expect(judge({ allowlist: [rule], denylist: [`${vendor}/*`] }, "m1", id), rule).toBe(false);
    }
  });

  it("reads every rule for such an id as it reads it for an id of no backend", () => {
    const models = ["m1", "gpt-4o", "openai/gpt-4o", "openai:gpt-4o", "mistral:7b", "ID/m1"];
    const rules = [...RULES.split(" "), "ID/*", "ID:*", "ID/m1", "ID:openai/*", "mistral:7b"];
    for (const [id] of SHARED.filter(([, vendor]) => !["ollama", "lmstudio"].includes(vendor))) {
      for (const model of models) {
        for (const rule of rules) {
          const as = (name: string) =>
            judge({ allowlist: [rule.replace("ID", name)] }, model.replace("ID", name), name);
          if (rule.startsWith(id)) continue; // a rule of the list that names this very id
          expect(as(id), `${rule} for ${model} on ${id}`).toBe(as("somebox"));
        }
      }
    }
  });

  it("permits the model's id as it is written, and no short name of Omega's", () => {
    expect(judge({ allowlist: ["anthropic/*"] }, "anthropic/m1", "claude")).toBe(true);
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    expect(judge({ allowlist: ["sonnet"] }, full, "claude", "sonnet")).toBe(false);
    expect(judge({ allowlist: [full] }, full, "claude", "sonnet")).toBe(true);
    expect(judge({ allowlist: [full], denylist: ["sonnet"] }, full, "claude", "sonnet")).toBe(
      false,
    );
  });
});
