import { describe, expect, it } from "vitest";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import {
  checkedClaudeCodeEnv,
  checkedClaudeCodeModel,
  checkedClaudeCodeModelError,
} from "./claude-code-checked-model.js";
import { oneShotFailureDetail } from "./one-shot-turn-failure.js";

const full = canonicalizeModelAlias("anthropic", "sonnet");
const start = (models: object | undefined, typed: string, env: NodeJS.ProcessEnv = {}) => {
  const checked = checkedClaudeCodeModel(models === undefined ? {} : { models }, typed, env);
  return checked.ok ? checked.model : checked.reason;
};
/** Rules that hold only for the model that was checked, and rules that hold for whichever one Claude Code runs. */
const exact = [
  { denylist: ["claude-opus-4-1"] },
  { denylist: ["*-9-9"] },
  { allowlist: ["claude-*"] },
  { allowlist: ["*sonnet-*", "claude-code/sonnet-*"] },
];
const loose = [
  undefined,
  {},
  { defaultModel: "sonnet" },
  { denylist: [] },
  { denylist: ["openai/*"] },
  { allowlist: ["sonnet"] },
  { allowlist: ["anthropic/*"] },
  { allowlist: ["claude-code/*"] },
  { allowlist: ["*"] },
];

describe("the model and environment Claude Code is started with under managed model rules", () => {
  it("is the full name of a short one where a rule needs the model that was checked, with the context size typed", () => {
    for (const models of exact)
      for (const typed of ["sonnet", "Sonnet", "anthropic/sonnet", "claude-code/sonnet"]) {
        expect(start(models, typed), `${typed} ${JSON.stringify(models)}`).toBe(full);
        expect(start(models, `${typed}[1m]`)).toBe(`${full}[1m]`);
      }
  });

  it("is the name as it was typed where the rules permit any model Claude Code has for it, as in 1.9.0", () => {
    const env = { ANTHROPIC_DEFAULT_SONNET_MODEL: "corp-sonnet" };
    for (const models of loose)
      for (const typed of ["sonnet", "Sonnet", "anthropic/sonnet", "sonnet[1m]"])
        expect(start(models, typed, env), `${typed} ${JSON.stringify(models)}`).toBe(typed);
    for (const typed of [full, `${full}[1m]`, "claude-opus-4-1", "best", "acme/sonnet"])
      expect(start(exact[0], typed, env)).toBe(typed);
  });

  it("is the model Claude Code's own variable sets for the short name, when the rules permit that one too", () => {
    const env = {
      ANTHROPIC_DEFAULT_SONNET_MODEL: "corp-sonnet",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-1",
    };
    expect(start({ denylist: ["claude-opus-4-1"] }, "sonnet", env)).toBe("corp-sonnet");
    expect(start({ denylist: ["claude-opus-4-1"] }, "sonnet[1m]", env)).toBe("corp-sonnet[1m]");
    expect(start({ denylist: ["claude-opus-4-1"] }, "haiku", env)).toBe(
      canonicalizeModelAlias("anthropic", "haiku"),
    );
    const refused = start({ denylist: ["claude-opus-4-1"] }, "opus", env);
    expect(refused).toMatch(
      /^ANTHROPIC_DEFAULT_OPUS_MODEL sets Claude Code's model for "opus" to "claude-opus-4-1", which your organization's model rules don't permit: /u,
    );
    expect(start({ allowlist: ["claude-*"] }, "sonnet", env)).toContain(
      "ANTHROPIC_DEFAULT_SONNET_MODEL sets Claude Code's model",
    );
    expect(
      start({ denylist: ["claude-*-1"] }, "sonnet", { ANTHROPIC_DEFAULT_SONNET_MODEL: "--x" }),
    ).toContain("which is no model name");
  });

  it("is the full name for a short one that the variable sets, under a rule that needs it", () => {
    const opus = canonicalizeModelAlias("anthropic", "opus");
    const pin = (value: string) => ({ ANTHROPIC_DEFAULT_SONNET_MODEL: value });
    for (const models of [{ denylist: ["claude-opus-4-1"] }, { allowlist: ["claude-*"] }])
      for (const [value, typed, model] of [
        ["opus", "sonnet", opus],
        ["Opus", "sonnet", opus],
        ["opus", "sonnet[1m]", `${opus}[1m]`],
      ] as const)
        expect(start(models, typed, pin(value)), `${value} for ${typed}`).toBe(model);
    expect(start({ denylist: ["claude-opus-4-1"] }, "sonnet", pin("opus[1m]"))).toBe(`${opus}[1m]`);
    expect(start({ denylist: [opus] }, "sonnet", pin("opus"))).toContain('to "opus", which your');
    expect(start({ denylist: ["claude-opus-4-1"] }, "sonnet", pin("best"))).toContain('to "best"');
    // The allowlist permits whichever model Claude Code has for `opus`, and the denylist is about other vendors.
    expect(start({ allowlist: [full, "opus"] }, "sonnet", pin("opus"))).toBe("opus");
    expect(start({ denylist: ["openai/*"] }, "sonnet", pin("opus"))).toBe("sonnet");
  });

  const pins = [
    "us.anthropic.claude-opus-5-6-v1:0",
    "anthropic.claude-opus-5-6",
    "claude-opus-5-6@20260801",
  ];
  it("is a pinned Bedrock or Vertex AI id under an allowlist that permits its model, and only that", () => {
    for (const id of pins) {
      const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: id };
      expect(start({ allowlist: ["claude-*"] }, "opus", env)).toBe(id);
      expect(
        checkedClaudeCodeModel({ models: { allowlist: ["claude-opus-5-5"] } }, "opus", env).ok,
      ).toBe(false);
    }
  });

  it("is a pinned Bedrock or Vertex AI id under a denylist unless a rule is about its model", () => {
    for (const id of pins) {
      const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: id };
      expect(start({ denylist: ["claude-opus-4-1"] }, "opus", env)).toBe(id);
      expect(start({ denylist: ["claude-opus-5-6"] }, "opus", env)).toContain(`to "${id}", which`);
    }
  });

  it("is named in an error about that model, before what Claude Code and the server say", () => {
    const body = JSON.stringify({ type: "error", error: { message: `model: ${full}` } });
    const told = checkedClaudeCodeModelError("sonnet", full, `API Error: 404 ${body}`);
    expect(told).toMatch(/^Your organization's model rules make Omega start Claude Code on /u);
    expect(told.endsWith(`another permitted model. API Error: 404 model: ${full}`)).toBe(true);
    expect(oneShotFailureDetail(told)).toBe(told);
    for (const cut of [`404 ${body.slice(0, -2)}`, `404 {${full}}`, `404 "${full}"`])
      expect(checkedClaudeCodeModelError("sonnet", full, cut).endsWith(cut)).toBe(true);
    for (const [typed, error] of [
      [full, `404 ${body}`],
      ["sonnet", "404 {}"],
    ] as const)
      expect(checkedClaudeCodeModelError(typed, full, error)).toBe(error);
  });

  it("keeps Claude Code on that model only where a rule needs it", () => {
    const env = { PATH: "/bin", CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "0" };
    const kept = { PATH: "/bin", CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1" };
    for (const models of [
      { denylist: ["claude-opus-5-6"] },
      { allowlist: ["claude-opus-4-1"] },
      { allowlist: ["claude-opus-4-*"] },
    ])
      expect(
        checkedClaudeCodeEnv({ models }, "claude-opus-4-1", env),
        JSON.stringify(models),
      ).toEqual(kept);
    for (const models of [
      { denylist: ["openai/*"] },
      { allowlist: ["claude-*"] },
      { allowlist: ["*"] },
    ])
      expect(checkedClaudeCodeEnv({ models }, "claude-opus-4-1", env), JSON.stringify(models)).toBe(
        env,
      );
    expect(checkedClaudeCodeEnv({}, "claude-opus-4-1", env)).toBe(env);
    expect(
      checkedClaudeCodeEnv({ models: { denylist: ["claude-opus-5-6"] } }, undefined, env),
    ).toBe(env);
  });
});
