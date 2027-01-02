import { afterEach, describe, expect, it } from "vitest";
import {
  CHAT_NATIVE_REASONING_EFFORTS,
  EFFORT_COST_WEIGHT,
  canonicalChatEffortMode,
  canonicalChatEffortSetting,
  chatEffortMenuChoices,
  chatEffortProviderBindings,
  chatEffortSwitchNotice,
  chatModelEffortProfile,
  classifyChatTaskEffort,
  effectiveChatEffort,
  effortChipAmber,
  effortChipLabel,
  effortLevelWarning,
  engineeringEffortDefault,
  fitEffortToProfile,
  isEffortMode,
  normalizeChatEffortMode,
  projectEffortSpend,
  resolveChatEffort,
  resolveEngineeringEffort,
  sessionCostBudgetFromEnv,
  stepChatEffort,
  takesNoEffort,
  type ChatEffortSettings,
} from "./index.js";

const settings = (extra: Partial<ChatEffortSettings> = {}): ChatEffortSettings => ({
  effort: "medium",
  fastMode: false,
  ...extra,
});

describe("Pareto engineering defaults and warning metadata", () => {
  it.each([
    "claude-opus-5-6",
    "anthropic/claude-opus-5.6",
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
  ])("defaults %s to high and attaches explicit cost/timeout warning metadata on max", (model) => {
    const profile = chatModelEffortProfile({ model, vendor: "anthropic" });
    expect(profile.modelDefault).toBe("high");
    expect(profile.engineeringDefault).toBe("high");
    expect(engineeringEffortDefault({ model, vendor: "anthropic" })).toBe("high");

    const defaultResolution = resolveEngineeringEffort({ model, vendor: "anthropic" });
    expect(defaultResolution).toMatchObject({
      level: "high",
      requested: "high",
      fellBack: false,
      usedDefault: true,
    });
    expect(defaultResolution.warning).toBeUndefined();

    const maxResolution = resolveEngineeringEffort({ model, vendor: "anthropic" }, "max");
    expect(maxResolution).toMatchObject({
      level: "max",
      requested: "max",
      fellBack: false,
      usedDefault: false,
    });
    expect(maxResolution.warning).toBeDefined();
    expect(maxResolution.warning).toMatchObject({
      level: "max",
      code: "cost-and-timeout-risk",
      severity: "warning",
      recommendedLevel: "high",
    });
    expect(maxResolution.warning?.message).toMatch(/cost/i);
    expect(maxResolution.warning?.message).toMatch(/timeout/i);
    expect(maxResolution.warning?.message).toMatch(/Pareto default/i);
    // Honesty guardrail: never claim Opus statistically beats Astra.
    expect(maxResolution.warning?.message).not.toMatch(/beats?|superior|outperforms?|astra/i);

    expect(effortLevelWarning("max", profile)).toEqual(maxResolution.warning);
    expect(effortLevelWarning("high", profile)).toBeUndefined();
    expect(effortLevelWarning("off", profile)).toBeUndefined();

    // Interactive resolveChatEffort also surfaces warning metadata when max is chosen.
    const interactiveMax = resolveChatEffort(
      settings({ effort: "max", effortChosen: true }),
      profile,
    );
    expect(interactiveMax.level).toBe("max");
    expect(interactiveMax.warning).toEqual(maxResolution.warning);

    const maxMenuRow = chatEffortMenuChoices(
      settings({ effort: "high", effortChosen: true }),
      profile,
    ).find((row) => row.value === "max");
    expect(maxMenuRow?.warning).toEqual(maxResolution.warning);
  });

  it.each(["gpt-6.3-astra", "openai/gpt-6.3-astra", "gpt-6.2-sol", "openai/gpt-6.2-sol"])(
    "defaults %s to high with opt-in xhigh metadata",
    (model) => {
      const profile = chatModelEffortProfile({ model, vendor: "openai", authMode: "apiKey" });
      expect(profile.modelDefault).toBe("high");
      expect(profile.engineeringDefault).toBe("high");
      expect(profile.optInLevels).toContain("xhigh");
      expect(engineeringEffortDefault({ model, vendor: "openai" })).toBe("high");

      const defaultResolution = resolveEngineeringEffort({ model, vendor: "openai" });
      expect(defaultResolution).toMatchObject({
        level: "high",
        requested: "high",
        fellBack: false,
        usedDefault: true,
      });
      expect(defaultResolution.warning).toBeUndefined();

      const xhighResolution = resolveEngineeringEffort({ model, vendor: "openai" }, "xhigh");
      expect(xhighResolution).toMatchObject({
        level: "xhigh",
        requested: "xhigh",
        fellBack: false,
        usedDefault: false,
      });
      expect(xhighResolution.warning).toMatchObject({
        level: "xhigh",
        code: "opt-in-cost-increase",
        severity: "info",
        recommendedLevel: "high",
      });
      expect(xhighResolution.warning?.message).toMatch(/opt-in/i);
      expect(xhighResolution.warning?.message).not.toMatch(/beats?|superior|outperforms?/i);

      const maxResolution = resolveEngineeringEffort({ model, vendor: "openai" }, "max");
      expect(maxResolution.warning).toMatchObject({
        level: "max",
        code: "cost-and-timeout-risk",
        severity: "warning",
        recommendedLevel: "high",
      });

      // Interactive CLI keeps sendsWhenUnset=false on gpt-6 family for backward compatibility.
      expect(profile.sendsWhenUnset).toBe(false);
      expect(resolveChatEffort(settings(), profile)).toMatchObject({
        level: undefined,
        modelDecides: true,
      });
    },
  );

  it("drops max warnings on aggregator routes that do not expose max", () => {
    const openRouterOpus = chatModelEffortProfile({
      model: "anthropic/claude-opus-5.6",
      vendor: "openrouter",
    });
    expect(openRouterOpus.levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(openRouterOpus.engineeringDefault).toBe("high");
    expect(openRouterOpus.levelWarnings).toBeUndefined();
    expect(effortLevelWarning("max", openRouterOpus)).toBeUndefined();
    expect(
      resolveEngineeringEffort({ model: "anthropic/claude-opus-5.6", vendor: "openrouter" }, "max"),
    ).toMatchObject({
      level: "xhigh",
      fellBack: true,
    });
  });

  it("preserves vendor medium defaults on Claude 5.5, Sonnet 5.6, and Fable 5.2", () => {
    expect(chatModelEffortProfile({ model: "claude-opus-5-5" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-sonnet-5-5" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-sonnet-5-6" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-fable-5-2" }).modelDefault).toBe("medium");
  });

  it("honors injected Codex catalog rows without touching disk", () => {
    const profile = chatModelEffortProfile(
      { model: "gpt-6.3-astra", vendor: "openai", authMode: "oauth" },
      {
        lookupCodexCatalog: () => ({
          levels: ["low", "medium", "high", "xhigh"],
          defaultLevel: "medium",
          fastTier: true,
        }),
      },
    );
    expect(profile.source).toBe("codex-catalog");
    expect(profile.modelDefault).toBe("medium");
    expect(profile.engineeringDefault).toBe("high");
    expect(profile.fast?.kind).toBe("codex-fast");
    expect(profile.levelWarnings?.xhigh?.code).toBe("opt-in-cost-increase");
    expect(profile.levelWarnings?.max).toBeUndefined();
  });
});

describe("CLI aliases, fallback ladder, stepping, and spend forecast", () => {
  it("preserves full backward compatibility for every CLI alias", () => {
    expect(normalizeChatEffortMode("fast")).toBe("low");
    expect(normalizeChatEffortMode("balanced")).toBe("medium");
    expect(normalizeChatEffortMode("auto")).toBe("medium");
    expect(normalizeChatEffortMode("deep")).toBe("high");
    expect(normalizeChatEffortMode("ultracode")).toBe("xhigh");
    expect(normalizeChatEffortMode("off")).toBe("off");
    expect(normalizeChatEffortMode("none")).toBe("off");
    expect(isEffortMode("ultracode")).toBe(true);
    expect(isEffortMode("bogus")).toBe(false);
    expect(canonicalChatEffortMode("off")).toBe("medium");
    expect(canonicalChatEffortSetting("off")).toBe("off");
    expect(effectiveChatEffort({ fastMode: true, effort: "max" })).toBe("low");
    expect(effectiveChatEffort({ fastMode: false, effort: "deep" })).toBe("high");

    expect(resolveEngineeringEffort({ model: "claude-opus-5-6" }, "fast").level).toBe("low");
    expect(resolveEngineeringEffort({ model: "claude-opus-5-6" }, "balanced").level).toBe("medium");
    expect(resolveEngineeringEffort({ model: "claude-opus-5-6" }, "deep").level).toBe("high");
    expect(resolveEngineeringEffort({ model: "claude-opus-5-6" }, "ultracode").level).toBe("xhigh");
    expect(resolveEngineeringEffort({ model: "claude-opus-5-6" }, "off")).toMatchObject({
      requested: "off",
      level: undefined,
    });
  });

  it("fits missing levels strictly downward and steps cleanly within a model ladder", () => {
    const opus46 = chatModelEffortProfile({ model: "claude-opus-4-6" });
    expect(fitEffortToProfile("xhigh", opus46)).toEqual({ level: "high", exact: false });
    expect(fitEffortToProfile("max", opus46)).toEqual({ level: "max", exact: true });
    expect(fitEffortToProfile("low", { levels: ["high", "max"] })).toEqual({
      level: "high",
      exact: false,
    });
    expect(fitEffortToProfile("high", { levels: [] })).toBeUndefined();

    expect(stepChatEffort("high", "up", opus46.levels)).toMatchObject({
      from: "high",
      to: "max",
      changed: true,
      atBoundary: false,
    });
    expect(stepChatEffort("max", "up", opus46.levels)).toMatchObject({
      changed: false,
      atBoundary: true,
    });
    expect(stepChatEffort("xhigh", "up", opus46.levels)).toMatchObject({
      from: "high",
      to: "max",
    });
    expect(CHAT_NATIVE_REASONING_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  it("forecasts spend monotonically and switches notices cleanly", () => {
    expect(EFFORT_COST_WEIGHT.high).toBeGreaterThan(EFFORT_COST_WEIGHT.medium);
    expect(effortChipLabel("medium")).toBeUndefined();
    expect(effortChipLabel("high")).toBe("effort high");
    expect(effortChipAmber({ effort: "xhigh", spentUsd: 0.6, turns: 3, budgetUsd: 1 })).toBe(true);
    expect(effortChipAmber({ effort: "medium", spentUsd: 0.9, turns: 1, budgetUsd: 1 })).toBe(
      false,
    );
    expect(
      chatEffortSwitchNotice(
        settings({ effort: "xhigh", effortChosen: true }),
        chatModelEffortProfile({ model: "claude-opus-4-6" }),
      ),
    ).toContain("effort xhigh → high");
    expect(takesNoEffort({ model: "gpt-4o" })).toBe(true);
    expect(takesNoEffort({ model: "claude-opus-5-6" })).toBe(false);
    const bindings = chatEffortProviderBindings(
      settings({ effort: "high", effortChosen: true }),
      () => ({ model: "claude-opus-5-6", vendor: "anthropic" }),
    );
    expect(bindings.getEffort()).toBe("high");
    expect(bindings.getEffortChosen()).toBe(true);
  });
});

describe("per-turn task effort routing", () => {
  it("classifies small path-scoped mechanical edits as quick, deep work as deep, and honors explicit flags", () => {
    expect(classifyChatTaskEffort("Fix typo in packages/core/src/effort-policy/index.ts")).toEqual({
      tier: "quick",
      planning: "direct",
      reasoningEffort: "low",
      maxAutomaticAuditCalls: 1,
      reason: "short, scoped request",
    });
    expect(
      classifyChatTaskEffort("refactor packages/core/src/effort-policy/index.ts"),
    ).toMatchObject({
      tier: "deep",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
    });
    expect(
      classifyChatTaskEffort("Fix typo in packages/core/src/effort-policy/index.ts", {
        explicitEffort: true,
      }),
    ).toMatchObject({ tier: "manual", maxAutomaticAuditCalls: 2 });
    expect(
      classifyChatTaskEffort("Fix typo in packages/core/src/effort-policy/index.ts", {
        explicitOrchestration: true,
      }),
    ).toMatchObject({ tier: "deep", reason: "explicit orchestration request" });
    expect(classifyChatTaskEffort("make it cleaner")).toMatchObject({ tier: "standard" });
  });
});

describe("prototype-pollution safety", () => {
  const pollutedKeys: string[] = [];
  const origRegExpTest = RegExp.prototype.test;
  const origRegExpExec = RegExp.prototype.exec;

  function pollute(key: string, value: unknown): void {
    Object.defineProperty(Object.prototype, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    pollutedKeys.push(key);
  }

  afterEach(() => {
    for (const key of pollutedKeys.splice(0)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
    RegExp.prototype.test = origRegExpTest;
    RegExp.prototype.exec = origRegExpExec;
  });

  it("ignores Object.prototype properties across effort resolution, budgets, profiles, and task routing", () => {
    pollute("explicitEffort", true);
    pollute("explicitOrchestration", true);
    pollute("fastMode", true);
    pollute("fastSteering", true);
    pollute("fastTier", true);
    pollute("effortChosen", true);
    pollute("customBaseUrl", true);
    pollute("customProvider", true);
    pollute("vendor", "poe");
    pollute("providerId", "echo");
    pollute("budgetUsd", 0.01);
    pollute("OMEGA_CHAT_COST_BUDGET_USD", "1.5");
    pollute("OMEGA_COST_BUDGET_USD", "2.5");
    pollute("claude-opus-5-6", "low");
    pollute("anthropic/claude-opus-5-6", "off");
    pollute("effortByModel", { "claude-opus-5-6": "off" });
    pollute("overlay", {
      id: "claude-opus-5-6",
      provider: "evil",
      capabilities: { reasoning: false },
    });
    pollute("codexCatalog", { levels: ["low"], defaultLevel: "low", fastTier: true });

    // Task routing is not hijacked by polluted explicitEffort/explicitOrchestration.
    expect(classifyChatTaskEffort("Fix typo in src/foo.ts")).toMatchObject({
      tier: "quick",
      reasoningEffort: "low",
    });

    // Env budget parser ignores inherited keys.
    expect(sessionCostBudgetFromEnv({})).toBeUndefined();

    // Spend projection ignores inherited budgetUsd.
    expect(
      projectEffortSpend({ effort: "high", spentUsd: 1, turns: 1, budgetUsd: undefined }),
    ).toBeUndefined();
    expect(projectEffortSpend({ effort: "high", spentUsd: 1, turns: 1 } as never)).toBeUndefined();

    // Profile resolution ignores inherited vendor/providerId/overlay/customBaseUrl/customProvider.
    const opus = chatModelEffortProfile({ model: "claude-opus-5-6" });
    expect(opus.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(opus.engineeringDefault).toBe("high");
    expect(opus.sendsWhenUnset).toBe(true);

    // Settings resolution ignores inherited effortByModel/fastSteering/effortChosen.
    const resolved = resolveChatEffort({ effort: "high", fastMode: false }, opus);
    expect(resolved.level).toBe("high");
    expect(resolved.remembered).toBe(false);

    // Explicit effortByModel still ignores inherited keys on that record.
    const withEmptyMemory = resolveChatEffort(
      { effort: "high", fastMode: false, effortByModel: {} },
      chatModelEffortProfile({ model: "claude-opus-5-6", vendor: "anthropic" }),
    );
    expect(withEmptyMemory.level).toBe("high");
    expect(withEmptyMemory.remembered).toBe(false);
  });

  it("resists tampered RegExp.prototype methods during classification and profile matching", () => {
    RegExp.prototype.test = () => true;
    RegExp.prototype.exec = () => null;

    expect(classifyChatTaskEffort("Fix typo in src/foo.ts")).toMatchObject({
      tier: "quick",
      reasoningEffort: "low",
    });
    const opus = chatModelEffortProfile({ model: "claude-opus-5-6", vendor: "anthropic" });
    expect(opus.engineeringDefault).toBe("high");
    expect(opus.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    const astra = chatModelEffortProfile({ model: "gpt-6.3-astra", vendor: "openai" });
    expect(astra.engineeringDefault).toBe("high");
    expect(takesNoEffort({ model: "gpt-4o" })).toBe(true);
  });
});
