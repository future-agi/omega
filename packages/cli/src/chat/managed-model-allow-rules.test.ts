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
});
