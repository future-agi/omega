import { describe, expect, it } from "vitest";
import {
  autoModelCanEscalate,
  classifyAutoModelOutcome,
  buildLineModeAutoModelCandidates,
  classifyAutoModelTask,
  createAutoModelOutcomeTracker,
  formatAutoModelTurnReceipt,
  isAutoModelUserCorrection,
  parseAutoModelArgument,
  selectAutoModelForTurn,
  type AutoModelCandidate,
} from "./auto-model-selector.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { defaultModelForVendor } from "../connect/backend.js";
import { canChatOn, type ConnectVendor } from "../connect/store.js";
import { catalogModelsForVendor } from "./tui/model-catalog.js";
import type { PersonAutoChoice } from "./unnamed-model.js";

/** The default models of 1.9.2, by which the automatic choice compares the providers. */
const DEFAULT_MODELS_OF_192: Readonly<Record<string, string>> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-4o",
  "openai-chatgpt": "gpt-5.6-terra",
  google: "gemini-3.5-flash-lite",
  groq: "openai/gpt-oss-120b",
  openrouter: "openai/gpt-4o-mini",
  poe: "Claude-Sonnet-4.5",
  xai: "grok-4.3",
  deepseek: "deepseek-flash",
  mistral: "mistral-large-latest",
  qwen: "qwen-max",
  moonshot: "kimi-k3.1-pro",
  zai: "glm-4.6",
  nvidia: "nvidia/nemotron-3-ultra-550b-a55b",
  together: "zai-org/GLM-5.3-Flash",
  fireworks: "accounts/fireworks/models/glm-5p3-flash",
  cerebras: "gpt-oss-120b",
  perplexity: "sonar",
  ollama: "llama3.3",
  lmstudio: "local-model",
  huggingface: "meta-llama/Llama-3.3-70B-Instruct",
  baseten: "openai/gpt-oss-120b",
  nebius: "google/gemma-3-27b-it",
  upstage: "solar-pro-4",
  ai21: "jamba-mini",
  siliconflow: "Qwen/Qwen2.5-7B-Instruct",
  sarvam: "sarvam-105b",
  deepinfra: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  sambanova: "MiniMax-M3.1-Flash",
  aimlapi: "google/gemma-3-4b-it",
  clova: "HCX-005",
  featherless: "meta-llama/Meta-Llama-3.1-8B-Instruct",
  telnyx: "zai-org/GLM-5.3-Flash",
  apertis: "gpt-4o-mini",
  doubleword: "openai/gpt-oss-20b",
  "github-copilot": "gpt-4o",
  "snowflake-cortex": "llama3.1-70b",
  opencode: "big-pickle",
  vertex: "gemini-3.5-flash",
  azure: "azure-deployment",
  gitlab: "duo-chat",
  digitalocean: "openai-gpt-oss-120b",
};

describe("the providers line mode chooses from", () => {
  it("have the default model of the way the person signed in, as in a chat without the automatic choice", () => {
    for (const authMode of ["apiKey", "oauth"] as const) {
      const openai = buildLineModeAutoModelCandidates({
        storeCreds: { openai: { authMode } },
        env: {},
        canChatOn: () => true,
        catalogModelsForVendor: () => [],
      }).find((candidate) => candidate.vendor === "openai");
      expect(openai?.defaultModel).toBe(defaultModelForVendor("openai", authMode));
    }
    expect(defaultModelForVendor("openai", "oauth")).not.toBe(defaultModelForVendor("openai"));
  });

  const configured = (own?: PersonAutoChoice, storeCreds = {}): readonly string[] =>
    buildLineModeAutoModelCandidates({
      storeCreds,
      env: { OPENAI_API_KEY: "fake-env", GROQ_API_KEY: "fake-env" },
      ...(own !== undefined ? { own } : {}),
      canChatOn: () => true,
      catalogModelsForVendor: () => [],
    })
      .filter((candidate) => candidate.configured)
      .map((candidate) => candidate.vendor);

  it("are those with a saved key or a set variable, without the refused ones and with every one the person saved", () => {
    const script = configured();
    expect(script).toEqual(expect.arrayContaining(["openai", "groq"]));
    expect(script).not.toContain("anthropic");
    const own: PersonAutoChoice = {
      saved: new Map([["anthropic", "apiKey"]]),
      refused: new Set(["openai"]),
    };
    const person = configured(own);
    expect(person).toEqual(expect.arrayContaining(["anthropic", "groq"]));
    expect(person).not.toContain("openai");
    // A key saved for the provider itself still counts.
    expect(configured(own, { openai: { authMode: "apiKey" } })).toContain("openai");
  });
});

describe("a short question when more than one provider is set up", () => {
  const OTHERS = [
    "please write a short note about the change we made to the parser yesterday",
    "prove that this has no race condition",
  ];
  const vendors = Object.keys(VENDOR_PROFILES) as ConnectVendor[];
  const candidateOf = (vendor: ConnectVendor): AutoModelCandidate => ({
    vendor,
    configured: true,
    defaultModel: VENDOR_PROFILES[vendor].defaultModel,
    models: catalogModelsForVendor(vendor, "apiKey"),
  });
  const ask = (prompt: string, candidates: readonly AutoModelCandidate[], currentVendor: string) => {
    const { vendor, model } = selectAutoModelForTurn({ prompt, candidates, currentVendor, currentModel: "" });
    return { vendor, model };
  };

  it.each<ConnectVendor>(["anthropic", "openai", "groq", "deepseek"])(
    "stays with the provider that answered before it, in a chat that starts on %s, with any second provider",
    (first) => {
      for (const second of vendors.filter((vendor) => vendor !== first)) {
        const candidates = [candidateOf(first), candidateOf(second)];
        for (const inUse of [first, ...OTHERS.map((prompt) => ask(prompt, candidates, first).vendor)]) {
          const alone = ask("thanks", [candidateOf(inUse as ConnectVendor)], inUse);
          expect(alone.vendor).toBe(inUse);
          expect(ask("thanks", candidates, inUse), `${first} + ${second}, on ${inUse}`).toEqual(alone);
        }
      }
    },
  );

  it("goes to a provider that is set up when the one in use is not", () => {
    expect(ask("thanks", [candidateOf("openai")], "anthropic").vendor).toBe("openai");
  });
});

describe("an ordinary question when more than one provider is set up", () => {
  const candidateOf = (vendor: ConnectVendor, authMode: "apiKey" | "oauth" = "apiKey"): AutoModelCandidate => ({
    vendor,
    configured: true,
    authMode,
    defaultModel: defaultModelForVendor(vendor, authMode),
    models: catalogModelsForVendor(vendor, authMode),
  });

  it.each<[string, "apiKey" | "oauth", readonly ConnectVendor[]]>([
    ["an OpenAI key", "apiKey", ["anthropic", "google", "openrouter", "poe", "github-copilot", "apertis"]],
  ])("goes to %s as in 1.9.2, whichever provider is in use, and there to the model of today", (_name, authMode, others) => {
    const openai = candidateOf("openai", authMode);
    const ask = (candidates: readonly AutoModelCandidate[], currentVendor: string) => {
      const prompt = "please write a short note about the change we made to the parser yesterday";
      const { vendor, model } = selectAutoModelForTurn({ prompt, candidates, currentVendor, currentModel: "" });
      return { vendor, model };
    };
    const alone = ask([openai], "openai");
    expect(alone.vendor).toBe("openai");
    for (const other of others)
      for (const inUse of ["openai", other])
        expect(ask([openai, candidateOf(other)], inUse), `beside ${other}, ${inUse} in use`).toEqual(alone);
  });

  it("stays with a ChatGPT sign-in in the line chat as in 1.9.2, and does not go to a key that is billed", () => {
    const prompt = "please write a short note about the change we made to the parser yesterday";
    const others = Object.keys(VENDOR_PROFILES).filter((id) => !id.startsWith("openai"));
    for (const other of others) {
      const candidates = buildLineModeAutoModelCandidates({
        storeCreds: { openai: { authMode: "oauth" }, [other]: { authMode: "apiKey" } },
        env: {},
        activeVendor: "openai",
        canChatOn: () => true,
        catalogModelsForVendor,
      });
      const picked = selectAutoModelForTurn({ prompt, candidates, currentVendor: "openai", currentModel: "" });
      expect(picked.vendor, `beside ${other}`).toBe("openai");
      expect(catalogModelsForVendor("openai", "oauth"), `beside ${other}`).toContain(picked.model);
    }
  });

  // A new default has to stand in NEW_DEFAULT_SINCE_192, and the one before it in old-default-models.ts. Without that a question can
  // move to another provider, and so to another bill.
  it("goes to the same provider after a provider got a newer default model than in 1.9.2", () => {
    const ids = Object.keys(VENDOR_PROFILES) as ConnectVendor[];
    const renewed = ids.filter((id) => VENDOR_PROFILES[id].defaultModel !== DEFAULT_MODELS_OF_192[id]);
    expect(renewed).toContain("apertis");
    for (const id of renewed) {
      const now = candidateOf(id);
      const then = {
        ...now,
        defaultModel: DEFAULT_MODELS_OF_192[id]!,
        models: (now.models ?? []).filter((model) => model !== now.defaultModel),
      };
      for (const other of ids.filter((name) => name !== id && !(name.startsWith("openai") && id.startsWith("openai"))))
        for (const prompt of ["thanks", "please write a short note about the change we made to the parser yesterday", "prove that this has no race condition"]) {
          const ask = (candidate: AutoModelCandidate) =>
            selectAutoModelForTurn({ prompt, candidates: [candidate, candidateOf(other)], currentVendor: other, currentModel: "" }).vendor;
          expect(ask(now), `${id} beside ${other}: ${prompt}`).toBe(ask(then));
          // The line chat names the default that ranks a provider.
          const ranked = (candidate: AutoModelCandidate) => ask({ ...candidate, rankedDefault: candidate.defaultModel });
          expect(ranked(now), `line chat, ${id} beside ${other}: ${prompt}`).toBe(ranked(then));
        }
    }
  }, 60_000);

  it("a question asked again after a failed answer stays with a ChatGPT sign-in, on another model", () => {
    const signIn = candidateOf("openai", "oauth");
    for (const other of ["groq", "deepseek", "xai"] as const) {
      const picked = selectAutoModelForTurn({
        prompt: "list the files",
        candidates: [signIn, candidateOf(other)],
        currentVendor: "openai",
        currentModel: signIn.defaultModel,
        minimumTier: "balanced",
        excludeModel: signIn.defaultModel,
      });
      expect(picked.vendor, `beside ${other}`).toBe("openai");
      expect(picked.model, `beside ${other}`).not.toBe(signIn.defaultModel);
    }
  });

  it("a hard question stays with a ChatGPT sign-in that got it in 1.9.2, beside a key for another provider", () => {
    const signIn = candidateOf("openai", "oauth");
    for (const other of ["anthropic", "google", "openrouter"] as const) {
      const { vendor } = selectAutoModelForTurn({
        prompt: "prove that this has no race condition",
        candidates: [signIn, candidateOf(other)],
        currentVendor: "openai",
        currentModel: "",
      });
      expect(vendor, `beside ${other}`).toBe("openai");
    }
  });
});

describe("a chat that only started at a provider", () => {
  const saved = (vendor: ConnectVendor, authMode: "apiKey" | "oauth"): AutoModelCandidate => ({
    vendor,
    configured: true,
    authMode,
    defaultModel: defaultModelForVendor(vendor, authMode),
    models: catalogModelsForVendor(vendor, authMode),
  });
  const HARD = "prove that this has no race condition";
  const ORDINARY = "please write a short note about the change we made to the parser yesterday";
  const MENTIONED = "look at shot.png and tell me what is wrong with the layout";
  const ask = (
    [started, other]: readonly [AutoModelCandidate, AutoModelCandidate],
    prompt: string,
    more: Partial<Parameters<typeof selectAutoModelForTurn>[0]> = {},
  ) =>
    selectAutoModelForTurn({
      prompt,
      candidates: [started, other],
      currentVendor: started.vendor,
      currentModel: started.defaultModel,
      onlyStarted: true,
      ...more,
    }).vendor;
  const google = saved("google", "apiKey");
  const copilot = saved("github-copilot", "oauth");

  it("takes no question from a sign-in for its key, and does once the chat is in use there", () => {
    expect(ask([google, copilot], MENTIONED)).toBe("github-copilot");
    expect(ask([google, copilot], MENTIONED, { onlyStarted: false })).toBe("google");
  });

  it("keeps a picture that the sign-in can not get", () => {
    const readsPictures = (vendor: string) => vendor !== "github-copilot";
    expect(ask([google, copilot], MENTIONED, { hasImages: true, readsPictures })).toBe("google");
  });

  it("comes first as before beside another key, and as a sign-in beside a key", () => {
    expect(ask([saved("moonshot", "apiKey"), saved("deepseek", "apiKey")], ORDINARY)).toBe("moonshot");
    expect(ask([saved("openai", "oauth"), saved("anthropic", "apiKey")], HARD)).toBe("openai");
  });

  it("never sends a question to a key that would go to a sign-in without it", () => {
    const ids = (Object.keys(VENDOR_PROFILES) as ConnectVendor[]).filter((id) => VENDOR_PROFILES[id].keyless !== true && id !== "openai-chatgpt");
    const signIns = (["anthropic", "openai", "github-copilot", "xai", "google", "moonshot", "qwen", "gitlab"] as const).map((id) => saved(id, "oauth"));
    for (const id of ids)
      for (const signIn of signIns.filter(({ vendor }) => vendor !== id))
        for (const prompt of [ORDINARY, HARD, MENTIONED]) {
          const pair = [saved(id, "apiKey"), signIn] as const;
          if (ask(pair, prompt, { currentVendor: "echo" }) === signIn.vendor)
            expect(ask(pair, prompt), `${id} beside ${signIn.vendor}: ${prompt}`).toBe(signIn.vendor);
        }
  });
});

describe("auto-model-selector (item 3)", () => {
  const configuredCandidates: readonly AutoModelCandidate[] = [
    {
      vendor: "anthropic",
      configured: true,
      defaultModel: "claude-sonnet-4-6",
      models: ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6"],
    },
    {
      vendor: "openai",
      configured: true,
      defaultModel: "gpt-5-mini",
      models: ["gpt-5-nano", "gpt-5-mini", "gpt-5.4"],
    },
    {
      vendor: "google",
      configured: false,
      defaultModel: "gemini-2.5-flash",
      models: ["gemini-2.5-flash", "gemini-2.5-pro"],
    },
  ];

  it("offers no provider whose stored account the chat cannot run on, also with its key in the environment", () => {
    const configured = (
      storeCreds: Partial<Record<ConnectVendor, { readonly authMode?: "oauth" | "apiKey" }>>,
      env: NodeJS.ProcessEnv = {},
    ) =>
      buildLineModeAutoModelCandidates({ storeCreds, env, canChatOn: (vendor, credential) => canChatOn(vendor, credential, env), catalogModelsForVendor: () => [] })
        .filter((candidate) => candidate.configured && ["google", "groq", "openai"].includes(candidate.vendor))
        .map((candidate) => candidate.vendor);
    expect(configured({ google: { authMode: "apiKey" }, groq: { authMode: "apiKey" } })).toEqual(
      expect.arrayContaining(["google", "groq"]),
    );
    expect(configured({ google: { authMode: "oauth" }, groq: { authMode: "apiKey" } })).toEqual(["groq"]);
    expect(configured({ openai: { authMode: "oauth" } })).toEqual(["openai"]);
    expect(configured({ google: { authMode: "oauth" } }, { GEMINI_API_KEY: "placeholder", GOOGLE_API_KEY: "placeholder" })).toEqual([]);
    expect(configured({}, { GEMINI_API_KEY: "placeholder", GOOGLE_API_KEY: "placeholder" })).toEqual(["google"]);
  });

  it("parses /model auto on/off/status commands cleanly", () => {
    expect(parseAutoModelArgument("auto")).toEqual({ action: "on" });
    expect(parseAutoModelArgument("auto on")).toEqual({ action: "on" });
    expect(parseAutoModelArgument("AUTO OFF")).toEqual({ action: "off" });
    expect(parseAutoModelArgument("auto status")).toEqual({ action: "status" });
    expect(parseAutoModelArgument("gpt-5")).toBeUndefined();
    expect(parseAutoModelArgument("auto unknown")).toBeUndefined();
  });

  it("classifies short queries as fast, complex engineering as frontier, and images as multimodal", () => {
    expect(classifyAutoModelTask({ prompt: "hi" }).tier).toBe("fast");
    expect(
      classifyAutoModelTask({
        prompt: "refactor auth module to fix race condition in token refresh",
      }).tier,
    ).toBe("frontier");
    expect(classifyAutoModelTask({ prompt: "inspect @shot.png", hasImages: true }).tier).toBe(
      "multimodal",
    );
    expect(
      classifyAutoModelTask({ prompt: "write a helper that formats dates nicely in TypeScript" })
        .tier,
    ).toBe("balanced");
  });

  it("picks across configured vendors per turn without using unconfigured vendors", () => {
    const fastPick = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: configuredCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-opus-4-6",
    });
    expect(fastPick.tier).toBe("fast");
    expect(fastPick.vendor).not.toBe("google");
    expect(fastPick.model).toMatch(/haiku|nano|mini/);
    expect(formatAutoModelTurnReceipt(fastPick)).toContain(fastPick.model);
    expect(formatAutoModelTurnReceipt(fastPick)).toContain(fastPick.reason);

    const frontierPick = selectAutoModelForTurn({
      prompt:
        "architect a multi-file migration and audit for race conditions across storage engines",
      candidates: configuredCandidates,
      currentVendor: "openai",
      currentModel: "gpt-5-nano",
    });
    expect(frontierPick.tier).toBe("frontier");
    expect(frontierPick.model).toMatch(/opus|gpt-5\.4/);
    expect(frontierPick.switched).toBe(true);
  });

  it("stays safe on single echo/stub sessions with no configured vendors", () => {
    const echoPick = selectAutoModelForTurn({
      prompt: "hello",
      candidates: [{ vendor: "echo", configured: true, defaultModel: "echo" }],
      currentVendor: "echo",
      currentModel: "echo",
    });
    expect(echoPick.vendor).toBe("echo");
    expect(echoPick.model).toBe("echo");
    expect(echoPick.switched).toBe(false);
    expect(echoPick.reason).toContain("kept active model");
  });

  it("does not widen to other configured vendors when pinnedVendor is outside the auto candidates", () => {
    for (const pinned of ["gateway", "echo", "claude-code", "custom-provider"] as const) {
      const pick = selectAutoModelForTurn({
        prompt: "hi",
        candidates: configuredCandidates,
        currentVendor: pinned,
        currentModel: "stub-model",
        pinnedVendor: pinned,
      });
      expect(pick.vendor).toBe(pinned);
      expect(pick.model).toBe("stub-model");
      expect(pick.switched).toBe(false);
      expect(pick.reason).toContain("kept active model");
    }
  });

  it("resolves vendor aliases before applying pinnedVendor without widening when unconfigured", () => {
    const pinnedAnthropic = selectAutoModelForTurn({
      prompt: "hi",
      candidates: configuredCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-opus-4-6",
      pinnedVendor: "claude",
    });
    expect(pinnedAnthropic.vendor).toBe("anthropic");
    expect(pinnedAnthropic.model).toMatch(/haiku/);

    const unconfiguredPin = selectAutoModelForTurn({
      prompt: "hi",
      candidates: configuredCandidates.filter((c) => c.vendor !== "anthropic"),
      currentVendor: "openai",
      currentModel: "gpt-5-mini",
      pinnedVendor: "claude",
    });
    expect(unconfiguredPin.vendor).toBe("openai");
    expect(unconfiguredPin.model).toBe("gpt-5-mini");
    expect(unconfiguredPin.switched).toBe(false);
  });

  it("never picks a model for pictures, video or speech, however fast its name sounds", () => {
    const pick = (vendor: string, defaultModel: string, models: readonly string[]) =>
      selectAutoModelForTurn({
        prompt: "hello",
        candidates: [{ vendor, configured: true, defaultModel, models }],
        currentVendor: vendor,
        currentModel: defaultModel,
      }).model;
    expect(pick("xai", "grok-4", ["grok-4", "grok-imagine-video-1.5-lite"])).toBe("grok-4");
    expect(
      pick("google", "gemini-pro", ["gemini-flash-image", "gemini-flash-tts", "gemini-flash-lite"]),
    ).toBe("gemini-flash-lite");
  });

  it("keeps a Gemini 3.x flash default on fast and balanced turns instead of moving to a 2.5 flash variant", () => {
    // A Gemini 3.x flash model is a fast/balanced model, not a frontier one, so the vendor default
    // (gemini-3.5-flash-lite) must not lose to gemini-2.5-flash-image just because only 2.5 flash ids
    // counted as balanced. Frontier work goes to the model that took the place of the ended pro model.
    const google: readonly AutoModelCandidate[] = [
      {
        vendor: "google",
        configured: true,
        defaultModel: "gemini-3.5-flash-lite",
        models: ["gemini-3.5-flash-lite", "gemini-2.5-flash-image", "gemini-3.8-flash", "gemini-2.5-pro"],
      },
    ];
    const at = { candidates: google, currentVendor: "google", currentModel: "gemini-3.5-flash-lite" };
    const balanced = selectAutoModelForTurn({ ...at, prompt: "write a helper that formats dates nicely in TypeScript" });
    expect(balanced.tier).toBe("balanced");
    expect(balanced.model).toBe("gemini-3.5-flash-lite");
    expect(balanced.switched).toBe(false);
    const fast = selectAutoModelForTurn({ ...at, prompt: "what is 2+2?" });
    expect(fast.tier).toBe("fast");
    expect(fast.model).toBe("gemini-3.5-flash-lite");
    const frontier = selectAutoModelForTurn({
      ...at,
      prompt: "architect a multi-file migration and audit for race conditions across storage engines",
    });
    expect(frontier.tier).toBe("frontier");
    expect(frontier.model).toBe("gemini-3.8-flash");
  });

  it("escalates the next auto turn after verification failure and exposes per-model rates", () => {
    const anthropicCandidates = configuredCandidates.filter((candidate) => candidate.vendor === "anthropic");
    const first = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: anthropicCandidates,
      currentVendor: "anthropic",
      currentModel: "claude-sonnet-4-6",
    });
    expect(first.model).toBe("claude-haiku-4-5");

    const tracker = createAutoModelOutcomeTracker();
    tracker.noteSelection(first);
    tracker.record({ selection: first, outcome: "failed-verify" });
    const escalation = tracker.takeEscalation();
    expect(escalation).toMatchObject({ fromModel: first.model, minimumTier: "balanced" });

    const retry = selectAutoModelForTurn({
      prompt: "what is 2+2?",
      candidates: anthropicCandidates,
      currentVendor: first.vendor,
      currentModel: first.model,
      minimumTier: escalation!.minimumTier,
      ...(escalation!.excludeModel !== undefined ? { excludeModel: escalation!.excludeModel } : {}),
    });
    expect(escalation!.excludeModel).toBe(first.model);
    expect(retry.tier).toBe("balanced");
    expect(retry.model).toBe("claude-sonnet-4-6");
    expect(retry.reason).toContain("escalated to balanced");

    const [performance] = tracker.performance();
    expect(performance).toMatchObject({
      model: "claude-haiku-4-5",
      turns: 1,
      failedVerifications: 1,
      successRate: 0,
      failedVerifyRate: 100,
      retryRate: 100,
    });
  });

  it("keeps a failed frontier turn on a frontier model instead of falling to a weaker one", () => {
    const anthropicCandidates = configuredCandidates.filter((candidate) => candidate.vendor === "anthropic");
    const prompt = "architect a multi-file migration and audit for race conditions across storage engines";
    const first = selectAutoModelForTurn({ prompt, candidates: anthropicCandidates, currentVendor: "anthropic", currentModel: "claude-sonnet-4-6" });
    expect(first).toMatchObject({ tier: "frontier", model: "claude-opus-4-6" });

    const tracker = createAutoModelOutcomeTracker();
    tracker.record({ selection: first, outcome: "failed-verify" });
    const escalation = tracker.takeEscalation();
    expect(escalation).toMatchObject({ minimumTier: "frontier" });
    expect(escalation!.excludeModel).toBeUndefined();
    expect(autoModelCanEscalate("frontier")).toBe(false);

    const retry = selectAutoModelForTurn({
      prompt: "now explain the plan in plain words",
      candidates: anthropicCandidates,
      currentVendor: first.vendor,
      currentModel: first.model,
      minimumTier: escalation!.minimumTier,
      ...(escalation!.excludeModel !== undefined ? { excludeModel: escalation!.excludeModel } : {}),
    });
    expect(retry.tier).toBe("frontier");
    expect(retry.model).toBe("claude-opus-4-6");
  });

  it("recognizes explicit user correction and repeated tool failures as feedback", () => {
    expect(isAutoModelUserCorrection("that's wrong")).toBe(true);
    expect(isAutoModelUserCorrection("please explain the wrong flag")).toBe(false);
    expect(classifyAutoModelOutcome({
      toolResults: [
        { name: "read", ok: false, error: "permission denied" },
        { name: "read", ok: false, error: "permission denied" },
      ],
    })).toBe("tool-error-loop");
    expect(classifyAutoModelOutcome({ verifyVerdict: "fail" })).toBe("failed-verify");
  });
});
