import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  chatEffortMenuChoices,
  chatEffortProviderBindings,
  chatEffortRouteFor,
  chatEffortStartNotice,
  chatEffortSwitchNotice,
  chatFastTierOn,
  chatSpeed,
  chatModelEffortProfile,
  chatRequestSpeed,
  effortKeptWords,
  fitEffortToProfile,
  formatChatEffortCard,
  openAiAuthModeFromProvider,
  resolveChatEffort,
  takesNoEffort,
  type ChatEffortSettings,
} from "./model-effort-profile.js";
import { resolveChatNativeReasoningEffort } from "./reasoning-effort-provider.js";
import { stepChatEffort, type ChatNativeReasoningEffort } from "./operator-effort.js";

const settings = (extra: Partial<ChatEffortSettings> = {}): ChatEffortSettings => ({
  effort: "medium",
  fastMode: false,
  ...extra,
});
const levels = (model: string, route: Record<string, unknown> = {}) =>
  chatModelEffortProfile({ model, ...route }).levels;

describe("chatModelEffortProfile: the levels each model takes", () => {
  it("Claude: 4.6 has max but no xhigh, 4.7+ and 5.x have both, earlier models take no effort", () => {
    expect(levels("claude-opus-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(levels("claude-sonnet-4-6")).toEqual(["low", "medium", "high", "max"]);
    expect(levels("claude-opus-4-7")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(levels("claude-opus-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(levels("claude-haiku-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(levels("claude-haiku-4-5")).toEqual([]);
    expect(chatModelEffortProfile({ model: "claude-haiku-4-5" }).noLevelsReason).toMatch(
      /thinking budget, not an effort level/,
    );
    // A name with no version keeps the ladder it always had.
    expect(levels("claude")).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("OpenAI: gpt-5 and minis stop at high, gpt-5.2+ adds xhigh, gpt-6 reaches max and runs on its own default", () => {
    expect(levels("gpt-5")).toEqual(["low", "medium", "high"]);
    expect(levels("gpt-5-mini")).toEqual(["low", "medium", "high"]);
    expect(levels("gpt-5.1")).toEqual(["low", "medium", "high"]);
    expect(levels("gpt-5.1-codex-max")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(levels("gpt-5.4-mini")).toEqual(["low", "medium", "high"]);
    expect(levels("gpt-5.5")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(levels("gpt-5.6-terra")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(levels("o3-mini")).toEqual(["low", "medium", "high"]);
    expect(levels("gpt-oss-120b")).toEqual(["low", "medium", "high"]);
    const gpt6 = chatModelEffortProfile({ model: "gpt-6-luna" });
    expect(gpt6.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(gpt6.sendsWhenUnset).toBe(false);
  });

  it("Gemini 2.5 and 3 take low/medium/high; a model with no reasoning control takes none, with a reason", () => {
    expect(levels("gemini-2.5-pro")).toEqual(["low", "medium", "high"]);
    expect(levels("gemini-3.5-flash")).toEqual(["low", "medium", "high"]);
    expect(levels("gemini-30-flash")).toEqual([]);
    // Each model's own default: medium on the 3.5-and-later Flash models, high on Pro and the older Flash, and
    // none named for Flash-Lite (its default, minimal, is below this ladder).
    expect(chatModelEffortProfile({ model: "gemini-3.5-flash" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "gemini-3.1-pro-preview" }).modelDefault).toBe("high");
    expect(chatModelEffortProfile({ model: "gemini-3-flash-preview" }).modelDefault).toBe("high");
    expect(chatModelEffortProfile({ model: "gemini-3.5-flash-lite" }).modelDefault).toBeUndefined();
    const plain = chatModelEffortProfile({ model: "gpt-4o" });
    expect(plain.levels).toEqual([]);
    expect(plain.noLevelsReason).toBe("gpt-4o has no effort levels, so there is nothing to choose");
    expect(levels("echo")).toEqual([]);
  });

  it("gemini-3-pro-preview has no medium, so it keeps its own default (high) until a level is picked", () => {
    const pro = chatModelEffortProfile({ model: "gemini-3-pro-preview" });
    expect(pro).toMatchObject({
      levels: ["low", "high"],
      modelDefault: "high",
      sendsWhenUnset: false,
    });
    expect(resolveChatEffort(settings(), pro)).toMatchObject({
      level: undefined,
      modelDecides: true,
    });
    expect(
      resolveChatEffort(settings({ effort: "medium", effortChosen: true }), pro),
    ).toMatchObject({ level: "low", fellBack: true });
    expect(resolveChatEffort(settings({ effort: "max", effortChosen: true }), pro)).toMatchObject({
      level: "high",
      fellBack: true,
    });
  });

  it("Gemini 4 takes low/medium/high and, never sent a level before, runs on its own default until one is picked", () => {
    const gemini4 = chatModelEffortProfile({ model: "gemini-4-pro" });
    expect(gemini4).toMatchObject({
      levels: ["low", "medium", "high"],
      sendsWhenUnset: false,
      family: "Gemini 4",
    });
    expect(resolveChatEffort(settings(), gemini4)).toMatchObject({
      level: undefined,
      modelDecides: true,
    });
    expect(
      resolveChatEffort(settings({ effort: "high", effortChosen: true }), gemini4),
    ).toMatchObject({ level: "high", fellBack: false });
  });

  it("Claude's default: medium on Fable 5.2, the 5.5 models and Sonnet 5.6, high on Opus 5.6 and elsewhere", () => {
    expect(chatModelEffortProfile({ model: "claude-opus-5-5" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-sonnet-5-5" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-opus-5-6" }).modelDefault).toBe("high");
    expect(chatModelEffortProfile({ model: "claude-sonnet-5-6" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-fable-5-2" }).modelDefault).toBe("medium");
    expect(chatModelEffortProfile({ model: "claude-opus-4-8" }).modelDefault).toBe("high");
  });

  it("Claude on Poe takes no effort: Poe lists supports_reasoning_effort false", () => {
    expect(levels("claude-sonnet-5.5", { vendor: "poe" })).toEqual([]);
  });

  it("max reaches only the vendor's own API: an aggregator route stops at xhigh", () => {
    expect(levels("claude-opus-4-8", { vendor: "anthropic" })).toContain("max");
    expect(levels("anthropic/claude-opus-4.8", { vendor: "openrouter" })).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(levels("anthropic/claude-opus-4.6", { vendor: "openrouter" })).toEqual([
      "low",
      "medium",
      "high",
    ]);
  });
});

describe("takesNoEffort: the models that a level of --effort is left out for", () => {
  it.each([
    "gpt-4o",
    "openai/gpt-4o-mini",
    "gpt-4o-2024-11-20",
    "chatgpt-4o-latest",
    "gpt-4.1-nano",
    "gpt-4",
    "gpt-4-turbo",
    "gpt-3.5-turbo",
    "llama-3.3-70b-versatile",
    "meta-llama/llama-3.3-70b-instruct:free",
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "Meta-Llama-3.1-8B-Instruct",
    "llama3.2:3b",
  ])("knows %s", (model) => {
    expect(takesNoEffort({ model })).toBe(true);
  });

  it.each([
    "grok-4",
    "some-new-model",
    "gpt-40",
    "gpt-5.5",
    "gpt-6-luna",
    "openai/gpt-oss-120b",
    "o3",
    "mistral-small-latest",
    "nvidia/llama-3.3-nemotron-super-49b-v1.5",
    "deepseek-r1-distill-llama-70b",
    "echo",
  ])("leaves the level to %s", (model) => {
    expect(takesNoEffort({ model })).toBe(false);
  });

  it("knows a Claude model with a thinking budget on Anthropic's own API only", () => {
    const old = { model: "claude-haiku-4-5", vendor: "anthropic" };
    expect(takesNoEffort(old)).toBe(true);
    expect(takesNoEffort({ ...old, customBaseUrl: true })).toBe(false);
    expect(takesNoEffort({ ...old, model: "claude-opus-5-6" })).toBe(false);
  });
});

describe("chatModelEffortProfile: fast tiers by route", () => {
  it("Anthropic fast mode: only Opus 5.5 / Fable 5.2 / Mythos 5.2 on api.anthropic.com", () => {
    expect(
      chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic" }).fast,
    ).toMatchObject({ kind: "anthropic-fast-mode", defaultOn: false });
    expect(
      chatModelEffortProfile({ model: "claude-fable-5-2", vendor: "anthropic" }).fast?.kind,
    ).toBe("anthropic-fast-mode");
    expect(
      chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "anthropic" }).fast,
    ).toBeUndefined();
    expect(
      chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic", customBaseUrl: true })
        .fast,
    ).toBeUndefined();
    expect(
      chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "openrouter" }).fast,
    ).toBeUndefined();
    expect(chatModelEffortProfile({ model: "claude-opus-5-5" }).fast).toBeUndefined();
  });

  it("OpenAI: priority processing on the API (off until it is asked for), the Fast tier on the ChatGPT-account backend", () => {
    expect(
      chatModelEffortProfile({ model: "gpt-5.5", vendor: "openai", authMode: "apiKey" }).fast,
    ).toMatchObject({ kind: "openai-priority", defaultOn: false });
    expect(
      chatModelEffortProfile({ model: "gpt-6-luna", vendor: "openai", authMode: "oauth" }).fast,
    ).toMatchObject({ kind: "codex-fast", defaultOn: false });
    expect(
      chatModelEffortProfile({ model: "gpt-5.1", vendor: "openai", authMode: "oauth" }).fast,
    ).toBeUndefined();
    // An auth route nobody could establish is offered nothing it cannot back.
    expect(
      chatModelEffortProfile({ model: "gpt-5.5", vendor: "openai", authMode: "unknown" }).fast,
    ).toBeUndefined();
    expect(
      chatModelEffortProfile({
        model: "gpt-5.5",
        vendor: "openai",
        authMode: "apiKey",
        customBaseUrl: true,
      }).fast,
    ).toBeUndefined();
  });

  it("OpenAI's API: a model with no effort setting still has the priority tier to choose", () => {
    const gpt4o = chatModelEffortProfile({ model: "gpt-4o", vendor: "openai", authMode: "apiKey" });
    expect(gpt4o.levels).toEqual([]);
    expect(gpt4o.fast).toMatchObject({ kind: "openai-priority", defaultOn: false });
    expect(chatRequestSpeed(settings(), gpt4o)).toBeUndefined();
    expect(chatRequestSpeed(settings({ fastTier: true }), gpt4o)).toBe("fast");
    expect(chatRequestSpeed(settings({ fastTier: false }), gpt4o)).toBe("standard");
    expect(chatEffortStartNotice(settings(), gpt4o)).toBeUndefined();
    // Elsewhere a model with no effort setting has no tier either.
    expect(
      chatModelEffortProfile({ model: "gpt-4o", vendor: "openai", authMode: "oauth" }).fast,
    ).toBeUndefined();
    expect(chatModelEffortProfile({ model: "llama-3.3-70b", vendor: "groq" }).fast).toBeUndefined();
  });

  it("openAiAuthModeFromProvider reads the route a built provider takes", () => {
    expect(
      openAiAuthModeFromProvider({ route: { providerId: "openai", endpointId: "codex" } }),
    ).toBe("oauth");
    expect(openAiAuthModeFromProvider({ route: { providerId: "openai", endpointId: "api" } })).toBe(
      "apiKey",
    );
    expect(
      openAiAuthModeFromProvider({ route: { providerId: "anthropic", endpointId: "api" } }),
    ).toBeUndefined();
    expect(openAiAuthModeFromProvider({})).toBeUndefined();
    expect(openAiAuthModeFromProvider(undefined)).toBeUndefined();
  });

  it("chatEffortRouteFor reads the same base-URL variables the Connect backend honours", () => {
    expect(
      chatEffortRouteFor({
        model: "claude-opus-5-5",
        vendor: "anthropic",
        env: { ANTHROPIC_BASE_URL: "https://proxy.example.invalid" },
      }).customBaseUrl,
    ).toBe(true);
    expect(
      chatEffortRouteFor({
        model: "gpt-5.5",
        vendor: "openai",
        env: { OPENAI_BASE_URL: "http://localhost:4000/v1" },
      }).customBaseUrl,
    ).toBe(true);
    expect(
      chatEffortRouteFor({ model: "gpt-5.5", vendor: "openai", env: {} }).customBaseUrl,
    ).toBeUndefined();
  });
});

describe("Codex catalog rows win on the ChatGPT-account backend", () => {
  let home: string | undefined;
  afterEach(() => {
    if (home !== undefined) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it("takes the row's levels (dropping spellings Omega has no rung for), its default, and its fast tier", () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-codex-cache-"));
    writeFileSync(
      path.join(home, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6-sol",
            visibility: "list",
            supported_reasoning_levels: [
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
              { effort: "ultra" },
            ],
            default_reasoning_level: "low",
            service_tiers: [
              { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
            ],
          },
          {
            slug: "gpt-5.5",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
            service_tiers: [],
          },
        ],
      }),
    );
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      const sol = chatModelEffortProfile({
        model: "gpt-6-sol",
        vendor: "openai",
        authMode: "oauth",
      });
      expect(sol).toMatchObject({
        source: "codex-catalog",
        levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
        modelDefault: "low",
      });
      expect(sol.fast?.kind).toBe("codex-fast");
      const five = chatModelEffortProfile({
        model: "gpt-5.5",
        vendor: "openai",
        authMode: "oauth",
      });
      expect(five).toMatchObject({ source: "codex-catalog", levels: ["low", "medium"] });
      expect(five.fast).toBeUndefined();
      // The API route is not described by the ChatGPT-account catalog.
      expect(
        chatModelEffortProfile({ model: "gpt-5.5", vendor: "openai", authMode: "apiKey" }).source,
      ).toBe("builtin");
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  });
});

describe("fitting, memory and fallback", () => {
  it("uses provider/model memory for known vendors and reads legacy bare keys", () => {
    const route = { model: "claude-opus-4-8", vendor: "anthropic" };
    const profile = chatModelEffortProfile(route);
    expect(profile.memoryKey).toBe("anthropic/claude-opus-4-8");
    expect(resolveChatEffort(settings({ effortByModel: { "anthropic/claude-opus-4-8": "max" } }), profile)).toMatchObject({ requested: "max", level: "max", remembered: true });
    expect(resolveChatEffort(settings({ effortByModel: { "claude-opus-4-8": "max" } }), profile)).toMatchObject({ requested: "max", level: "max", remembered: true });
  });

  it("a missing level falls back to the closest lower one, never upward", () => {
    const claude46 = chatModelEffortProfile({ model: "claude-opus-4-6" });
    expect(fitEffortToProfile("xhigh", claude46)).toEqual({ level: "high", exact: false });
    expect(fitEffortToProfile("max", claude46)).toEqual({ level: "max", exact: true });
    expect(fitEffortToProfile("max", chatModelEffortProfile({ model: "gpt-5.5" }))).toEqual({
      level: "xhigh",
      exact: false,
    });
    expect(fitEffortToProfile("low", { levels: ["high", "max"] })).toEqual({
      level: "high",
      exact: false,
    });
    expect(fitEffortToProfile("high", { levels: [] })).toBeUndefined();
  });

  it("each model keeps its own level; a model with none inherits the session level, fitted", () => {
    const state = settings({
      effort: "xhigh",
      effortChosen: true,
      effortByModel: { "claude-opus-4-8": "max" },
    });
    expect(
      resolveChatEffort(state, chatModelEffortProfile({ model: "claude-opus-4-8" })),
    ).toMatchObject({ level: "max", remembered: true, fellBack: false });
    expect(
      resolveChatEffort(state, chatModelEffortProfile({ model: "claude-opus-4-6" })),
    ).toMatchObject({ requested: "xhigh", level: "high", fellBack: true, remembered: false });
    expect(resolveChatEffort(state, chatModelEffortProfile({ model: "gpt-4o" }))).toMatchObject({
      level: undefined,
      fellBack: false,
    });
  });

  it("`/effort low` on one model does not override another model's own level; `/fast` steering holds them all at low", () => {
    // `/effort low` also sets the legacy fastMode flag (low and fast mode are one rung): it stays that model's level.
    const picked = settings({
      effort: "low",
      fastMode: true,
      effortChosen: true,
      effortByModel: { "claude-opus-5-5": "max", "claude-opus-4-6": "low" },
    });
    expect(
      resolveChatEffort(picked, chatModelEffortProfile({ model: "claude-opus-5-5" })),
    ).toMatchObject({ level: "max", remembered: true });
    expect(
      resolveChatEffort(picked, chatModelEffortProfile({ model: "claude-opus-4-7" })),
    ).toMatchObject({ level: "low" });
    const steering = { ...picked, fastSteering: true };
    expect(
      resolveChatEffort(steering, chatModelEffortProfile({ model: "claude-opus-5-5" })),
    ).toMatchObject({ level: "low", remembered: false });
  });

  it("gpt-6 runs on its own default until a level is picked, then carries it", () => {
    const profile = chatModelEffortProfile({ model: "gpt-6-luna" });
    expect(resolveChatEffort(settings(), profile)).toMatchObject({
      level: undefined,
      modelDecides: true,
    });
    expect(
      resolveChatEffort(settings({ effort: "high", effortChosen: true }), profile),
    ).toMatchObject({ level: "high", modelDecides: false });
    expect(
      resolveChatEffort(settings({ effortByModel: { "gpt-6-luna": "max" } }), profile),
    ).toMatchObject({ level: "max", remembered: true });
  });

  it("stepping walks only the model's own levels", () => {
    const claude46: readonly ChatNativeReasoningEffort[] = ["low", "medium", "high", "max"];
    expect(stepChatEffort("high", "up", claude46)).toMatchObject({ to: "max", changed: true });
    expect(stepChatEffort("max", "up", claude46)).toMatchObject({
      changed: false,
      atBoundary: true,
    });
    // A level the model lacks starts from its closest lower rung.
    expect(stepChatEffort("xhigh", "up", claude46)).toMatchObject({ from: "high", to: "max" });
    expect(stepChatEffort("high", "up")).toMatchObject({ to: "xhigh" });
  });
});

describe("fast tier state", () => {
  it("the fast tier stays off until the operator chooses; the request speed is sent only after a choice", () => {
    const api = chatModelEffortProfile({ model: "gpt-5.5", vendor: "openai", authMode: "apiKey" });
    expect(chatFastTierOn(settings(), api)).toBe(false);
    expect(chatRequestSpeed(settings(), api)).toBeUndefined();
    expect(chatRequestSpeed(settings({ fastTier: false }), api)).toBe("standard");
    const opus = chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic" });
    expect(chatFastTierOn(settings(), opus)).toBe(false);
    expect(chatRequestSpeed(settings({ fastTier: true }), opus)).toBe("fast");
    // A route without a tier never gets a speed.
    expect(
      chatRequestSpeed(
        settings({ fastTier: true }),
        chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "anthropic" }),
      ),
    ).toBeUndefined();
  });
});

describe("what the operator reads", () => {
  it("the /effort card shows the model's ladder, the level in use and, in one line, the speed with its own command", () => {
    const card = formatChatEffortCard(
      settings({ effort: "xhigh", effortChosen: true }),
      chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic" }),
      effortKeptWords(true),
    );
    expect(card).toContain("effort · claude-opus-5-5");
    expect(card).toContain("low · medium · high · [xhigh] · max");
    expect(card).toContain("speed is set apart from this: standard now, /fast on changes it");
    for (const line of card.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  });

  it("the card for a model with no levels says why and what to do", () => {
    const card = formatChatEffortCard(
      settings(),
      chatModelEffortProfile({ model: "gpt-4o" }),
      effortKeptWords(true),
    );
    expect(card).toBe("\n  gpt-4o has no effort levels, so there is nothing to choose.\n  /model picks one that has levels, from low to max.\n");
    expect(card).not.toMatch(/route|reasoning/u);
    const chosen = settings({ effort: "high", effortChosen: true });
    expect(formatChatEffortCard(chosen, chatModelEffortProfile({ model: "gpt-4o" }), effortKeptWords(true))).toContain("Your choice, high, counts again on a model that has them.");
  });

  it("an explicit off setting is shown as no effort sent", () => {
    const profile = chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic" });
    const resolved = resolveChatEffort(settings({ effort: "off", effortChosen: true }), profile);
    expect(resolved).toMatchObject({ requested: "off", level: undefined, modelDecides: false });
    expect(
      formatChatEffortCard(
        settings({ effort: "off", effortChosen: true }),
        profile,
        effortKeptWords(true),
      ),
    ).toContain("reasoning off: no effort is sent to claude-opus-5-5");
  });

  it("the menu lists only the model's levels, marks the one in use and the model default, and never names Fast", () => {
    const rows = chatEffortMenuChoices(
      settings({ effort: "high", effortChosen: true }),
      chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic" }),
    );
    expect(rows.map((row) => row.value)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
    expect(rows[2]!.summary).toMatch(/^model default · /);
    expect(rows[3]!.summary).toMatch(/^in use · /);
    expect(rows.map((row) => row.summary).join(" ")).not.toMatch(/fast/iu);
  });

  it("every model has the switch of its speed, and it says what Fast does there", () => {
    const speedOf = (route: Parameters<typeof chatModelEffortProfile>[0], over = {}) => chatSpeed(settings(over), chatModelEffortProfile(route), route);
    const opus = { model: "claude-opus-5-5", vendor: "anthropic" };
    expect(speedOf(opus)).toMatchObject({ on: false, says: "Fast: up to 2.5x faster output at 2x the token price, on its own rate limit.", short: "faster, at 2x the price" });
    expect(speedOf(opus, { fastTier: true }).on).toBe(true);
    // Fast on another model lowers the thinking everywhere; it never turns on a service that costs more.
    expect(speedOf(opus, { fastSteering: true }).on).toBe(false);
    const older = { model: "claude-opus-4-6", vendor: "anthropic" };
    expect(speedOf(older)).toMatchObject({ on: false, fasterModels: "claude-opus-5-5 or claude-fable-5-2" });
    expect(speedOf(older).says).toContain("has no faster service. Fast lets it think less");
    expect(speedOf(older, { fastSteering: true }).on).toBe(true);
    // `/effort low` is a level of thinking and not the switch.
    expect(speedOf(older, { effort: "low", fastMode: true }).on).toBe(false);
    expect(speedOf({ model: "gpt-4o" }).says).toContain("gpt-4o has one speed only");
  });

  it("a switch notice appears only when a setting does not carry over as it was", () => {
    const chosen = settings({ effort: "xhigh", effortChosen: true });
    expect(
      chatEffortSwitchNotice(chosen, chatModelEffortProfile({ model: "claude-opus-4-8" })),
    ).toBeUndefined();
    expect(
      chatEffortSwitchNotice(chosen, chatModelEffortProfile({ model: "claude-opus-4-6" })),
    ).toBe(
      "effort xhigh → high: claude-opus-4-6 has no xhigh, so its closest lower level is used. /effort shows what this model takes.",
    );
    expect(chatEffortSwitchNotice(chosen, chatModelEffortProfile({ model: "gpt-4o" }))).toMatch(
      /gpt-4o has no effort levels; your xhigh counts again on a model that has them/,
    );
    expect(
      chatEffortSwitchNotice(
        settings({ fastTier: true }),
        chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "anthropic" }),
      ),
    ).toMatch(/claude-opus-4-8 has no fast tier here, so it runs at standard speed/);
    expect(
      chatEffortSwitchNotice(settings(), chatModelEffortProfile({ model: "gpt-4o" })),
    ).toBeUndefined();
    // Fast costs more on every service, so it never goes along to another model without a word.
    const priority = chatModelEffortProfile({ model: "gpt-6-sol", vendor: "openai", authMode: "apiKey" });
    expect(chatEffortSwitchNotice(settings({ fastTier: true }), priority)).toBe(
      "Fast stays on for gpt-6-sol: faster, at a higher price. /fast off goes back to Standard.",
    );
    expect(chatEffortSwitchNotice(settings({ fastTier: false }), priority)).toBeUndefined();
  });

  it("a route that bills a faster tier by default says so once, until the operator chooses", () => {
    const standard = chatModelEffortProfile({ model: "gpt-5.5", vendor: "openai", authMode: "apiKey" });
    expect(chatEffortStartNotice(settings(), standard)).toBeUndefined();
    const api = { ...standard, fast: { ...standard.fast!, defaultOn: true } };
    expect(chatEffortStartNotice(settings(), api)).toMatch(
      /^priority processing is on by default on this route .*\/fast off uses the standard tier\.$/,
    );
    expect(chatEffortStartNotice(settings({ fastTier: true }), api)).toBeUndefined();
    expect(
      chatEffortStartNotice(
        settings(),
        chatModelEffortProfile({ model: "claude-opus-5-5", vendor: "anthropic" }),
      ),
    ).toBeUndefined();
  });
});

/**
 * The resolver this module replaced, kept here verbatim as a reference: every (model, effort) pair below must
 * give the same wire value, except the deliberate differences listed in `CHANGED`.
 */
function previousResolver(effort: string, model: string): string | undefined {
  const label = model.toLowerCase();
  const canonical =
    (
      {
        low: "low",
        fast: "low",
        medium: "medium",
        balanced: "medium",
        auto: "medium",
        high: "high",
        deep: "high",
        xhigh: "xhigh",
        max: "xhigh",
        ultracode: "xhigh",
      } as Record<string, string>
    )[effort] ?? "medium";
  const family = (() => {
    if (/\becho\b|\bomega-default\b/.test(label)) return "unsupported";
    if (/\bclaude\b/.test(label)) {
      const named = /claude-(?:opus|sonnet|haiku)-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?/.exec(label);
      const legacy = /claude-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?-(?:opus|sonnet|haiku)/.exec(label);
      const match = named ?? legacy;
      if (match === null) return "full";
      const major = Number(match[1]);
      const minor = match[2] === undefined ? 0 : Number(match[2]);
      return major > 4 || (major === 4 && minor >= 6) ? "full" : "unsupported";
    }
    if (/\bgpt-5(?:[.\-]\d+)?\b|\bgpt-oss\b/.test(label)) return "full";
    if (/(^|[\s/:_-])o[134](?:[\s/:_-]|$)|(^|[\s/:_-])o\d+(?:[\s/:_-]|$)/.test(label))
      return "standard";
    if (/\bgemini-(?:2\.5|3(?:\.\d+)?)(?:[\s/:_-]|$)/.test(label)) return "standard";
    return "unsupported";
  })();
  if (family === "unsupported") return undefined;
  return family === "standard" && canonical === "xhigh" ? "high" : canonical;
}

describe("the wire value matches the previous resolver except where a vendor rejects it", () => {
  const models = [
    "claude-opus-4-8",
    "claude-sonnet-5",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-3-7-sonnet",
    "claude",
    "gpt-5.5",
    "gpt-5.6-terra",
    "gpt-5.4",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5.1",
    "gpt-oss-20b",
    "o3",
    "o4-mini",
    "o1",
    "gemini-3.5-flash",
    "gemini-2.5-pro",
    "gemini-3.1-pro-preview",
    "gemini-30-flash",
    "gemini-4.0-pro",
    "gpt-4o",
    "gpt-6-luna",
    "gpt-6-sol",
    "echo",
    "omega-default",
    "llama-3.3-70b",
    "deepseek-chat",
  ];
  const efforts = [
    "low",
    "medium",
    "high",
    "xhigh",
    "fast",
    "balanced",
    "deep",
    "auto",
    "max",
    "ultracode",
  ];
  // Deliberate differences, each a level the vendor does not take on that model (or `max` now being its own rung).
  const CHANGED: Readonly<Record<string, string | undefined>> = {
    // Claude 4.6 has no xhigh (it arrived with 4.7): the closest lower level is high.
    "claude-opus-4-6|xhigh": "high",
    "claude-opus-4-6|ultracode": "high",
    "claude-sonnet-4-6|xhigh": "high",
    "claude-sonnet-4-6|ultracode": "high",
    // max is a real rung now: models that take it get it, Claude 4.6 included.
    "claude-opus-4-8|max": "max",
    "claude-sonnet-5|max": "max",
    "claude-opus-4-6|max": "max",
    "claude-sonnet-4-6|max": "max",
    // gpt-5, gpt-5-mini, gpt-5.1 and gpt-oss stop at high.
    "gpt-5|xhigh": "high",
    "gpt-5|ultracode": "high",
    "gpt-5|max": "high",
    "gpt-5-mini|xhigh": "high",
    "gpt-5-mini|ultracode": "high",
    "gpt-5-mini|max": "high",
    "gpt-5.1|xhigh": "high",
    "gpt-5.1|ultracode": "high",
    "gpt-5.1|max": "high",
    "gpt-oss-20b|xhigh": "high",
    "gpt-oss-20b|ultracode": "high",
    "gpt-oss-20b|max": "high",
  };

  it.each(models.flatMap((model) => efforts.map((effort) => [model, effort] as const)))(
    "%s at %s",
    (model, effort) => {
      const key = `${model}|${effort}`;
      const expected = Object.hasOwn(CHANGED, key) ? CHANGED[key] : previousResolver(effort, model);
      expect(resolveChatNativeReasoningEffort({ effort, model })).toBe(expected);
    },
  );
});

describe("model registry effort constraints", () => {
  const proxy = chatModelEffortProfile({
    model: "shared",
    vendor: "proxy",
    customProvider: true,
    overlay: {
      id: "shared", provider: "proxy", defaultEffort: "minimal",
      capabilities: { reasoning: ["none", "minimal", "medium", "xhigh"] },
    },
  });

  it("lists the provider's choices in order and restores a saved minimal default", () => {
    expect(chatEffortMenuChoices(settings(), proxy).map(row => row.value)).toEqual(["none", "minimal", "medium", "xhigh"]);
    expect(resolveChatEffort(settings(), proxy)).toMatchObject({ level: "minimal", modelDecides: false });
  });

  it("separates model memories across providers and gives explicit launch effort precedence", () => {
    const effortByModel = { "other/shared": "xhigh", "proxy/shared": "off" } as const;
    expect(resolveChatEffort(settings({effortByModel}), proxy)).toMatchObject({requested: "off", level: undefined, remembered: true});
    expect(resolveChatEffort(settings({effortByModel: {"other/shared":"medium"}}), proxy).level).toBe("minimal");
    expect(resolveChatEffort(settings({effortChosen:true, effort:"max"}), proxy)).toMatchObject({level:"xhigh", fellBack:true});
  });

  it.each([["minimal","minimal"],["low","minimal"],["medium","medium"],["high","medium"],["xhigh","xhigh"],["max","xhigh"]] as const)(
    "fits %s to %s on a sparse proxy ladder", (requested, expected) => {
      expect(fitEffortToProfile(requested, proxy)?.level).toBe(expected);
    },
  );

  it("never expands a native provider's ladder or re-enables an explicitly disabled wire field", () => {
    const overlay = {id:"claude-opus-4-6", provider:"anthropic", capabilities:{reasoning:["minimal","high","xhigh"] as const}};
    expect(levels(overlay.id, { vendor:"anthropic", overlay })).toEqual(["high"]);
    expect(levels(overlay.id, { customProvider:true, overlay:{...overlay, capabilities:{reasoningField:"none",reasoning:true}} })).toEqual([]);
  });

  it("offers opt-in effort levels for custom proxy models from providers.json without sending effort until chosen", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-custom-effort-"));
    try {
      writeFileSync(
        path.join(dir, "providers.json"),
        JSON.stringify({
          providers: [
            {
              id: "local-proxy",
              label: "Local Proxy",
              kind: "openai-compatible",
              baseUrl: "http://127.0.0.1:8317/v1",
              apiKeyEnv: "LOCAL_PROXY_KEY",
              defaultModel: "local-coder-70b",
              models: ["local-coder-70b", "custom-pro-1", "my-tuned-coder-v2", "gpt-4o"],
            },
            {
              id: "anthropic-proxy",
              label: "Anthropic Proxy",
              kind: "anthropic",
              baseUrl: "http://127.0.0.1:8318",
              apiKeyEnv: "ANTHROPIC_PROXY_KEY",
              defaultModel: "claude-proxy-opus",
              models: ["claude-proxy-opus"],
            },
          ],
        }),
      );
      const env = { OMEGA_HOME: dir };
      for (const id of ["local-coder-70b", "custom-pro-1", "my-tuned-coder-v2"]) {
        const route = chatEffortRouteFor({ model: id, vendor: "local-proxy", env });
        expect(route.customProvider).toBe(true);
        const profile = chatModelEffortProfile(route);
        expect(profile.levels).toEqual(["low", "medium", "high"]);
        expect(profile.sendsWhenUnset).toBe(false);
        expect(resolveChatEffort(settings(), profile)).toMatchObject({ level: undefined, modelDecides: true });
        expect(resolveChatEffort(settings({ effort: "high", effortChosen: true }), profile)).toMatchObject({
          level: "high",
          modelDecides: false,
        });
      }
      // Known non-reasoning models still have no effort levels unless overridden in models.json.
      expect(
        chatModelEffortProfile(chatEffortRouteFor({ model: "gpt-4o", vendor: "local-proxy", env })).levels,
      ).toEqual([]);
      // Regression: custom proxy models matching built-in ladders (including claude-proxy-opus,
      // claude-opus-4-6, gpt-5.2, gemini-2.5-pro) ALWAYS keep sendsWhenUnset: false so effort/adaptive
      // thinking is never sent until the operator explicitly picks an effort.
      const claudeProxyBeforeOverlay = chatEffortRouteFor({ model: "claude-proxy-opus", vendor: "anthropic-proxy", env });
      expect(claudeProxyBeforeOverlay.customProvider).toBe(true);
      const claudeProxyProfile = chatModelEffortProfile(claudeProxyBeforeOverlay);
      expect(claudeProxyProfile.levels).toEqual(["low", "medium", "high", "xhigh"]);
      expect(claudeProxyProfile.sendsWhenUnset).toBe(false);
      expect(resolveChatEffort(settings(), claudeProxyProfile)).toMatchObject({ level: undefined, modelDecides: true });
      expect(chatEffortProviderBindings(settings(), () => claudeProxyBeforeOverlay).getEffortChosen()).toBe(false);
      expect(resolveChatEffort(settings({ effort: "high", effortChosen: true }), claudeProxyProfile)).toMatchObject({
        level: "high",
        modelDecides: false,
      });

      for (const builtInNamed of ["claude-opus-4-6", "gpt-5.2", "gemini-2.5-pro"]) {
        const proxyProfile = chatModelEffortProfile(chatEffortRouteFor({ model: builtInNamed, vendor: "local-proxy", env }));
        expect(proxyProfile.levels.length, builtInNamed).toBeGreaterThan(0);
        expect(proxyProfile.sendsWhenUnset, builtInNamed).toBe(false);
        expect(resolveChatEffort(settings(), proxyProfile), builtInNamed).toMatchObject({ level: undefined, modelDecides: true });
      }

      // Anthropic custom proxy model gets effort levels and respects models.json overlay overrides,
      // still keeping sendsWhenUnset: false when no defaultEffort is configured.
      writeFileSync(
        path.join(dir, "models.json"),
        JSON.stringify({
          models: [
            {
              provider: "anthropic-proxy",
              id: "claude-proxy-opus",
              capabilities: { reasoning: ["low", "medium", "high", "max"] },
            },
          ],
        }),
      );
      const anthropicRoute = chatEffortRouteFor({ model: "claude-proxy-opus", vendor: "anthropic-proxy", env });
      expect(anthropicRoute.customProvider).toBe(true);
      const anthropicProfile = chatModelEffortProfile(anthropicRoute);
      expect(anthropicProfile.levels).toEqual(["low", "medium", "high", "max"]);
      expect(anthropicProfile.sendsWhenUnset).toBe(false);
      expect(resolveChatEffort(settings(), anthropicProfile)).toMatchObject({ level: undefined, modelDecides: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps sendsWhenUnset false on customBaseUrl routes (ANTHROPIC_BASE_URL / OPENAI_BASE_URL) until effort is chosen", () => {
    const anthRoute = chatEffortRouteFor({
      model: "claude-proxy-opus",
      vendor: "anthropic",
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8318" },
    });
    expect(anthRoute.customBaseUrl).toBe(true);
    const anthProfile = chatModelEffortProfile(anthRoute);
    expect(anthProfile.levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(anthProfile.sendsWhenUnset).toBe(false);
    expect(resolveChatEffort(settings(), anthProfile)).toMatchObject({ level: undefined, modelDecides: true });
    expect(chatEffortProviderBindings(settings(), () => anthRoute).getEffortChosen()).toBe(false);
    expect(resolveChatEffort(settings({ effort: "high", effortChosen: true }), anthProfile)).toMatchObject({
      level: "high",
      modelDecides: false,
    });

    const openaiRoute = chatEffortRouteFor({
      model: "gpt-5.2",
      vendor: "openai",
      env: { OPENAI_BASE_URL: "http://127.0.0.1:4000/v1" },
    });
    expect(openaiRoute.customBaseUrl).toBe(true);
    const openaiProfile = chatModelEffortProfile(openaiRoute);
    expect(openaiProfile.levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(openaiProfile.sendsWhenUnset).toBe(false);
    expect(resolveChatEffort(settings(), openaiProfile)).toMatchObject({ level: undefined, modelDecides: true });
  });

  it("prefers authoritative providers.json capabilities over shadowed models.json provider entries", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-dup-cap-"));
    try {
      writeFileSync(
        path.join(dir, "providers.json"),
        JSON.stringify({
          providers: [
            {
              id: "dup-proxy",
              label: "Dup Proxy",
              kind: "openai-compatible",
              baseUrl: "http://127.0.0.1:8317/v1",
              apiKeyEnv: "DUP_KEY",
              defaultModel: "custom-model",
              models: ["custom-model"],
              capabilities: { reasoning: false },
            },
            {
              id: "dup-plain",
              label: "Dup Plain",
              kind: "openai-compatible",
              baseUrl: "http://127.0.0.1:8318/v1",
              apiKeyEnv: "DUP_KEY",
              defaultModel: "custom-model",
              models: ["custom-model"],
            },
          ],
        }),
      );
      writeFileSync(
        path.join(dir, "models.json"),
        JSON.stringify({
          providers: {
            "dup-proxy": {
              baseUrl: "https://shadowed.example.test/v1",
              capabilities: { reasoning: ["high"] },
            },
            "dup-plain": {
              baseUrl: "https://shadowed.example.test/v1",
              capabilities: { reasoning: ["high"] },
            },
          },
        }),
      );
      const env = { OMEGA_HOME: dir };
      const disabledProfile = chatModelEffortProfile(chatEffortRouteFor({ model: "custom-model", vendor: "dup-proxy", env }));
      expect(disabledProfile.levels).toEqual([]);
      expect(disabledProfile.sendsWhenUnset).toBe(false);
      // Without capabilities on providers.json, shadowed models.json provider capabilities do not leak in.
      const plainProfile = chatModelEffortProfile(chatEffortRouteFor({ model: "custom-model", vendor: "dup-plain", env }));
      expect(plainProfile.levels).toEqual(["low", "medium", "high"]);
      expect(plainProfile.sendsWhenUnset).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never contaminates another provider via bare-key effort fallback", () => {
    const bareOnly = settings({ effortByModel: { "claude-opus-4-8": "max" } });
    // Native first-party vendor still honors legacy bare key when no other scoped entry exists.
    const nativeAnthropic = chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "anthropic" });
    expect(resolveChatEffort(bareOnly, nativeAnthropic)).toMatchObject({ requested: "max", remembered: true });
    // Custom proxy, custom base URL, and aggregator/other vendors must NOT inherit the bare key.
    const customProxy = chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "my-proxy", customProvider: true });
    expect(resolveChatEffort(bareOnly, customProxy)).toMatchObject({ remembered: false, modelDecides: true, level: undefined });
    const customUrl = chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "anthropic", customBaseUrl: true });
    expect(resolveChatEffort(bareOnly, customUrl)).toMatchObject({ remembered: false, modelDecides: true, level: undefined });
    const openrouter = chatModelEffortProfile({ model: "claude-opus-4-8", vendor: "openrouter" });
    expect(resolveChatEffort(bareOnly, openrouter)).toMatchObject({ remembered: false });
    // Once a scoped key exists for another provider, bare-key fallback is disabled even on native routes.
    const mixed = settings({ effortByModel: { "claude-opus-4-8": "max", "my-proxy/claude-opus-4-8": "low" } });
    expect(resolveChatEffort(mixed, customProxy)).toMatchObject({ requested: "low", level: "low", remembered: true });
    expect(resolveChatEffort(mixed, nativeAnthropic)).toMatchObject({ remembered: false });
  });
});
