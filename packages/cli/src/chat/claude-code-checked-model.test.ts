import { describe, expect, it } from "vitest";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import {
  checkedClaudeCodeEnv,
  checkedClaudeCodeModel,
  checkedClaudeCodeModelError,
} from "./claude-code-checked-model.js";
import { oneShotFailureDetail } from "./one-shot-turn-failure.js";

const rules = { models: { denylist: ["openai/*"] } };
const full = canonicalizeModelAlias("anthropic", "sonnet");

describe("the model and environment Claude Code is started with under managed model rules", () => {
  it("is the full name of a short one, with the context size it was typed with", () => {
    for (const typed of ["sonnet", "Sonnet", "anthropic/sonnet", "claude-code/sonnet"]) {
      expect(checkedClaudeCodeModel(rules, typed)).toBe(full);
      expect(checkedClaudeCodeModel(rules, `${typed}[1m]`)).toBe(`${full}[1m]`);
    }
  });

  it("is any other name as it was typed, and every name without model rules", () => {
    for (const typed of [full, `${full}[1m]`, "claude-opus-4-1", "best", "acme/sonnet"])
      expect(checkedClaudeCodeModel(rules, typed)).toBe(typed);
    for (const typed of ["sonnet", "anthropic/sonnet", "sonnet[1m]"])
      expect(checkedClaudeCodeModel({}, typed)).toBe(typed);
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

  it("keeps Claude Code on that model only while there are model rules", () => {
    const env = { PATH: "/bin", CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "0" };
    expect(checkedClaudeCodeEnv({}, env)).toBe(env);
    expect(checkedClaudeCodeEnv(rules, env)).toEqual({
      PATH: "/bin",
      CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
    });
  });
});
