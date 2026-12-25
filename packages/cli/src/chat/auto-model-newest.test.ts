import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  modelContextWindow,
  type ModelProvider,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapCliModelRetry } from "../backend-provider.js";
import { chatCommand } from "../chat-command.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { catalogRatesForVendor } from "../connect/models-dev.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { type ConnectVendor, OmegaConnectStore } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { createAutoModelRefusals, newestOfLine } from "./auto-model-newest.js";
import {
  autoModelCanEscalate,
  buildLineModeAutoModelCandidates,
  nextAutoModelTier,
  selectAutoModelForTurn,
  type AutoModelCandidate,
} from "./auto-model-selector.js";
import { defaultModelIn190 } from "./old-default-models.js";
import { OPENAI_SMALL_MODEL } from "./openai-small-model.js";
import { resolveAutoModelBackend } from "./previous-default-model.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { catalogModelsForVendor } from "./tui/model-catalog.js";

/** The managed settings of the machine; the file itself has to belong to root. */
const managed = vi.hoisted(() => ({
  models: undefined as { allowlist?: string[]; denylist?: string[] } | undefined,
  auth: undefined as { allowedLoginMethods: string[] } | undefined,
}));
vi.mock("./managed-settings.js", async (original) => ({
  ...(await original<typeof import("./managed-settings.js")>()),
  loadManagedSettings: () => ({
    active: managed.models !== undefined || managed.auth !== undefined,
    settings: {
      ...(managed.models !== undefined ? { models: managed.models } : {}),
      ...(managed.auth !== undefined ? { auth: managed.auth } : {}),
    },
    errors: [],
  }),
}));

const QUESTIONS = {
  fast: "list the files",
  balanced: "please write a short note about the change we made to the parser yesterday",
  frontier: "prove that this has no race condition",
  multimodal: "look at a.png",
};
const OPUS = VENDOR_PROFILES.anthropic.defaultModel;
const [LUNA, SOL] = [OPENAI_SMALL_MODEL, VENDOR_PROFILES.openai.defaultModel];

const candidateOf = (vendor: ConnectVendor, authMode?: "oauth"): AutoModelCandidate => ({
  vendor,
  configured: true,
  defaultModel: VENDOR_PROFILES[authMode === undefined ? vendor : "openai-chatgpt"].defaultModel,
  models: catalogModelsForVendor(vendor, authMode),
  ...(authMode !== undefined ? { authMode } : {}),
});
type More = Omit<Partial<Parameters<typeof selectAutoModelForTurn>[0]>, "candidates">;
const pick = (candidate: AutoModelCandidate, tier: keyof typeof QUESTIONS, more: More = {}) =>
  selectAutoModelForTurn({
    prompt: QUESTIONS[tier],
    candidates: [candidate],
    currentVendor: candidate.vendor,
    currentModel: candidate.defaultModel,
    ...more,
  });

describe("/model auto takes the newest model of a line", () => {
  it.each<[ConnectVendor, "oauth" | undefined, Record<keyof typeof QUESTIONS, string>]>([
    [
      "anthropic",
      undefined,
      {
        fast: canonicalizeModelAlias("anthropic", "haiku"),
        balanced: "claude-sonnet-5-6",
        frontier: OPUS,
        multimodal: OPUS,
      },
    ],
    ["openai", undefined, { fast: LUNA, balanced: SOL, frontier: SOL, multimodal: SOL }],
    ["openai", "oauth", { fast: LUNA, balanced: LUNA, frontier: SOL, multimodal: LUNA }],
    [
      "openrouter",
      undefined,
      {
        fast: `openai/${LUNA}`,
        balanced: `openai/${LUNA}`,
        frontier: `anthropic/${OPUS.replace(/-(\d+)$/u, ".$1")}`,
        multimodal: `openai/${LUNA}`,
      },
    ],
    [
      "google",
      undefined,
      {
        fast: "gemini-3.5-flash-lite",
        balanced: "gemini-3.5-flash-lite",
        frontier: "gemini-3.8-flash",
        multimodal: "gemini-3.8-flash",
      },
    ],
    [
      "qwen",
      undefined,
      {
        fast: "deepseek-v4.1-flash-1214",
        balanced: "qwen4-max",
        frontier: "qwen4-max",
        multimodal: "qwen3.7-plus",
      },
    ],
    [
      "deepseek",
      undefined,
      {
        fast: "deepseek-flash",
        balanced: "deepseek-flash",
        frontier: "deepseek-v4-pro",
        multimodal: "deepseek-flash",
      },
    ],
  ])("%s (%s)", (vendor, authMode, expected) => {
    const candidate = candidateOf(vendor, authMode);
    for (const tier of Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[])
      expect(pick(candidate, tier).model, tier).toBe(expected[tier]);
  });

  it("a hard question on a ChatGPT sign-in goes to the big model that the account has", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-codex-list-"));
    vi.stubEnv("CODEX_HOME", home);
    const list = (...slugs: string[]): void =>
      writeFileSync(
        path.join(home, "models_cache.json"),
        JSON.stringify({ models: slugs.map((slug) => ({ slug, visibility: "list" })) }),
      );
    const hard = (more: More = {}) => {
      const { model, before } = pick(candidateOf("openai", "oauth"), "frontier", more);
      return [model, before];
    };
    try {
      expect(hard()).toEqual([SOL, LUNA]); // no list: a refusal tells, and the default model answers
      expect(hard({ refused: new Set([`openai:${SOL}`]) })).toEqual([LUNA, undefined]);
      expect(hard({ excludeModel: SOL })).toEqual([LUNA, undefined]);
      // A key at an address of the person's own pays there, not the sign-in.
      const own = { ...candidateOf("openai", "oauth"), ownServer: true };
      expect(pick(own, "frontier").model).not.toBe(SOL);
      list("gpt-6-sol", LUNA, "gpt-6.1-sol", "gpt-5.5");
      expect(hard()).toEqual(["gpt-6.1-sol", LUNA]);
      expect(hard({ isAllowed: (_, model) => model !== "gpt-6.1-sol" })).toEqual(["gpt-6-sol", LUNA]);
      list(LUNA);
      expect(hard()).toEqual([LUNA, undefined]);
      list("gpt-6.3-astra", SOL, LUNA);
      expect(hard()).toEqual([SOL, LUNA]);
      expect(hard({ isAllowed: (_, model) => model !== LUNA })).toEqual([SOL, "gpt-6.1-terra"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a hard question stays with the ChatGPT sign-in when a key for another maker is there, as in 1.9.2", () => {
    const candidates = [candidateOf("mistral"), candidateOf("openai", "oauth")];
    const { vendor, model } = selectAutoModelForTurn({
      prompt: QUESTIONS.frontier,
      candidates,
      currentVendor: "mistral",
      currentModel: candidates[0]!.defaultModel,
    });
    expect([vendor, model]).toEqual(["openai", SOL]);
  });

  it("stays at the provider and is never dearer than the model it takes the place of", () => {
    let changed = 0;
    for (const vendor of Object.keys(VENDOR_PROFILES) as ConnectVendor[])
      for (const tier of Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[]) {
        const chosen = pick(candidateOf(vendor), tier);
        expect(chosen.vendor).toBe(vendor);
        // The default is only there for a model that has ended.
        if (chosen.before === undefined || chosen.before === VENDOR_PROFILES[vendor].defaultModel) continue;
        changed += 1;
        const rates = catalogRatesForVendor(vendor);
        const [now, before] = [rates[chosen.model] ?? [], rates[chosen.before] ?? []];
        expect(now, `${chosen.model} for ${chosen.before}`).toHaveLength(2);
        if (chosen.before === "qwen3-vl-plus") continue; // it ends, and the next one costs more
        now.forEach((rate, at) => expect(rate).toBeLessThanOrEqual(before[at] ?? 0));
      }
    expect(changed).toBeGreaterThan(0);
  });

  it("puts today's default where the default of 1.9.2 stood, so no question moves to another maker or size", () => {
    let stood = 0;
    // The providers whose default is a newer one than in 1.9.2.
    for (const backend of ["anthropic", "doubleword", "openai", "openai-chatgpt", "openrouter", "poe", "qwen", "zai"]) {
      const today =
        backend === "openai-chatgpt" ? candidateOf("openai", "oauth") : candidateOf(backend as ConnectVendor);
      const earlier = defaultModelIn190(backend)!;
      expect(earlier, backend).not.toBe(today.defaultModel);
      const then = {
        ...today,
        defaultModel: earlier,
        models: [earlier, ...(today.models ?? []).filter((id) => id !== today.defaultModel)],
      };
      for (const tier of Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[]) {
        if (pick(then, tier).model !== earlier) continue;
        stood += 1;
        expect(pick(today, tier).model, `${backend}, ${tier}`).toBe(today.defaultModel);
      }
    }
    expect(stood).toBeGreaterThan(10);
  });

  it("chooses no model whose provider has named its last day, also after an answer that failed", () => {
    // The providers' own pages, read on 24 December 2026.
    const ending: Partial<Record<ConnectVendor, RegExp>> = {
      openai: /^(?:gpt-4o|gpt-4\.1|gpt-5)(?:-mini|-nano)?$|^o3/u,
      openrouter: /^openai\/(?:(?:gpt-4o|gpt-4\.1|gpt-5)(?:-mini|-nano)?$|o3)/u,
      anthropic: /^claude-(?:opus|sonnet)-4-5/u,
      google: /^gemini-2\.5-(?:pro|flash)$/u,
      deepseek: /^deepseek-(?:v4-flash|chat|reasoner)/u,
      mistral: /^mistral-large-2512$/u,
      qwen: /^qwen(?:-(?:max|plus|flash)|3-vl-plus)$/u,
    };
    for (const [vendor, ends] of Object.entries(ending) as [ConnectVendor, RegExp][])
      for (const tier of Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[]) {
        const chosen = pick(candidateOf(vendor), tier);
        expect(chosen.model, `${vendor}, ${tier}`).not.toMatch(ends);
        if (!autoModelCanEscalate(tier)) continue;
        const more = { excludeModel: chosen.model, minimumTier: nextAutoModelTier(tier) };
        const next = pick(candidateOf(vendor), tier, more).model;
        expect(next, `${vendor}, after ${tier}`).not.toBe(chosen.model);
        // Two providers have nothing else of that size: the ended name still answers there.
        if (["qwen-max", "deepseek-v4-flash"].includes(next)) continue;
        expect(next, `${vendor}, after ${tier}`).not.toMatch(ends);
      }
  });

  it("goes on with the provider's default, not with a model that has ended", () => {
    const google = candidateOf("google");
    expect(pick(google, "frontier").before).toBe("gemini-3.5-flash-lite");
    const refused = new Set(["google:gemini-3.8-flash"]);
    expect(pick(google, "frontier", { refused }).model).toBe("gemini-3.5-flash-lite");
    expect(pick(candidateOf("deepseek"), "multimodal").before).toBeUndefined();
    // Not the default either, when it is the one that just failed or that the account was refused.
    for (const [vendor, tier, standard, ended] of [
      ["google", "frontier", "gemini-3.5-flash-lite", "gemini-2.5-pro"],
      ["deepseek", "multimodal", "deepseek-flash", "deepseek-v4-flash-vision-exp"],
      ["qwen", "frontier", "qwen4-max", "qwen-max"],
    ] as const) {
      const newest = vendor === "google" ? ["google:gemini-3.8-flash"] : [];
      for (const more of [
        { excludeModel: standard, refused: new Set(newest) },
        { refused: new Set([...newest, `${vendor}:${standard}`]) },
      ])
        expect(pick(candidateOf(vendor), tier, more).model, vendor).toBe(ended);
    }
    // The managed settings allow only the ended one.
    const isAllowed = (_vendor: string, model: string) => model === "gemini-2.5-pro";
    expect(pick(google, "frontier", { isAllowed }).model).toBe("gemini-2.5-pro");
    // A server of the person's own ends its models itself.
    expect(pick({ ...google, ownServer: true }, "frontier").model).toBe("gemini-2.5-pro");
  });

  it("compares versions and sizes, not words", () => {
    const at = (vendor: string, model: string, offered: string[]) =>
      newestOfLine(vendor, model, offered);
    expect(at("openai", "gpt-4.1-mini", [SOL, LUNA])).toBe(LUNA);
    expect(at("anthropic", "claude-opus-4-8", [OPUS])).toBe(OPUS);
    // No price in the list, newer than the table, a special edition, not offered, another line, a maker's name at another provider.
    expect(at("anthropic", "claude-opus-4-20250514", [OPUS])).toBeUndefined();
    expect(at("anthropic", "claude-opus-9-9", [OPUS])).toBeUndefined();
    expect(at("openai", "gpt-5.5-pro", [SOL, LUNA])).toBeUndefined();
    expect(at("openai", "gpt-5.5", [LUNA])).toBeUndefined();
    expect(at("openai", "gpt-5.3-codex", [SOL])).toBeUndefined();
    expect(at("github-copilot", "gpt-4o", [SOL])).toBeUndefined();
    expect(at("acme", "openai/gpt-5.5", [`openai/${SOL}`])).toBeUndefined();
  });

  it("keeps the model it chose before when the newest one may not be used", () => {
    const openai = candidateOf("openai");
    const hidden = { ...openai, models: (openai.models ?? []).filter((id) => id !== SOL) };
    for (const kept of [
      pick(openai, "frontier", { refused: new Set([`openai:${SOL}`]) }),
      pick(openai, "frontier", { isAllowed: (_vendor, model) => model !== SOL }),
      pick(openai, "frontier", { excludeModel: SOL }),
      pick({ ...openai, ownServer: true }, "frontier"),
      pick({ ...hidden, defaultModel: "gpt-4o" }, "frontier"),
    ]) {
      expect(kept.model).toBe("gpt-5.5");
      expect(kept.before).toBeUndefined();
    }
    // Once the default was refused, a picture goes to the default before it, as in the next chat.
    expect(pick(openai, "multimodal", { refused: new Set([`openai:${SOL}`]) }).model).toBe("gpt-4o");
    // The managed settings forbid the default: the choice names the one before it, which is asked.
    for (const tier of ["balanced", "multimodal"] as const)
      expect(pick(openai, tier, { isAllowed: (_vendor, model) => model !== SOL }).model, tier).toBe("gpt-4o");
    expect(pick(openai, "balanced", { isAllowed: () => false }).model).toBe(SOL);
    const signIn = candidateOf("openai", "oauth");
    for (const tier of ["fast", "balanced", "multimodal"] as const) {
      const without = (...ids: string[]) =>
        pick(signIn, tier, { isAllowed: (_vendor, model) => !ids.includes(model) }).model;
      expect(without(LUNA), tier).toBe(SOL);
      expect(without(LUNA, SOL), tier).toBe("gpt-6.1-terra");
    }
    // The managed settings allow only the newest one: there is no other to go on with.
    const only = pick(openai, "frontier", { isAllowed: (_vendor, model) => model === SOL });
    expect([only.model, only.before]).toEqual([SOL, undefined]);
    // A default that the person set, and a model that this account was refused.
    expect(pick({ ...openai, defaultModel: "gpt-5.5" }, "frontier").model).toBe("gpt-5.5");
    expect(pick(openai, "frontier", { refused: new Set(["openai:gpt-5.5"]) }).model).not.toBe(
      "gpt-5.5",
    );
  });

  it("takes nothing dearer when the account was refused the models before", () => {
    const refuse = (vendor: string, ...models: string[]) => ({
      refused: new Set(models.map((model) => `${vendor}:${model}`)),
    });
    // What each kind of question cost in 1.10.0.
    const cost = [
      ["openai", "fast", "gpt-4.1-mini"],
      ["openai", "balanced", "gpt-4o"],
      ["openai", "frontier", "gpt-5.5"],
      ["openai", "multimodal", "gpt-5.5"],
      ["anthropic", "fast", "claude-haiku-5-5"],
      ["zai", "fast", "glm-5.3-flash"],
    ] as const;
    for (const [vendor, tier, most] of cost) {
      const price = (model: string) => catalogRatesForVendor(vendor)[model] ?? [Infinity, Infinity];
      expect(price(most)[0], most).toBeLessThan(Infinity);
      const given: string[] = [];
      for (;;) {
        const { model, noneLeft } = pick(candidateOf(vendor), tier, refuse(vendor, ...given));
        if (noneLeft === true) {
          // Everything at that price was refused. The refused one is named again, never a dearer one.
          expect(given, `${vendor} ${tier}`).toContain(model);
          break;
        }
        expect(given, `${vendor} ${tier}`).not.toContain(model);
        price(model).forEach((rate, at) =>
          expect(rate, `${vendor} ${tier}: ${model}`).toBeLessThanOrEqual(price(most)[at]!),
        );
        given.push(model);
      }
    }
    // OpenRouter's list does not name the earlier default any more, but the account still has it.
    for (const tier of ["fast", "balanced", "multimodal"] as const)
      expect(pick(candidateOf("openrouter"), tier, refuse("openrouter", `openai/${LUNA}`)).model, tier).toBe(
        "openai/gpt-4o-mini",
      );
    // A sign-in goes on as at a start: never with the biggest model for a short question.
    const signIn = candidateOf("openai", "oauth");
    for (const tier of Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[]) {
      expect(pick(signIn, tier, refuse("openai", LUNA)), tier).toMatchObject({ model: SOL });
      expect(pick(signIn, tier, refuse("openai", LUNA)).before, tier).toBe("gpt-6.1-terra");
      expect(pick(signIn, tier, refuse("openai", LUNA, SOL)).model, tier).toBe("gpt-6.1-terra");
      const all = refuse("openai", LUNA, SOL, "gpt-6.1-terra", "gpt-5.6-terra");
      expect(pick(signIn, tier, all).noneLeft, tier).toBe(true);
    }
  });

  it("takes no pro edition of OpenAI after failed answers", () => {
    for (const vendor of ["openai", "openrouter"] as const)
      for (const excludeModel of [SOL, "gpt-5.5", "gpt-5.4", "openai/gpt-5.5", "anthropic/claude-opus-4.8"])
        expect(pick(candidateOf(vendor), "frontier", { excludeModel }).model, excludeModel).not.toMatch(/-pro/u);
    expect(pick(candidateOf("openai"), "frontier", { excludeModel: "gpt-5.5" }).model).toBe(SOL);
  });

  it("the line chat tells a server of the person's own from the provider", () => {
    const own = (env: NodeJS.ProcessEnv) =>
      buildLineModeAutoModelCandidates({
        storeCreds: {},
        env: { OPENAI_API_KEY: "test", ...env },
        isUnusedClaudeToken: () => false,
        catalogModelsForVendor: () => [],
      }).find(({ vendor }) => vendor === "openai")?.ownServer;
    expect(own({})).toBeUndefined();
    expect(own({ OPENAI_BASE_URL: "http://127.0.0.1:9/v1" })).toBe(true);
  });
});

describe("the newest model that the provider refuses for this account", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let asked: [model: string, credential: string | null][];
  let lines: string[];
  let refusedNow: number;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-auto-newest-"));
    env = { OMEGA_HOME: home, HOME: home, CODEX_HOME: path.join(home, "codex") };
    [asked, lines, refusedNow, managed.models] = [[], [], 0, undefined];
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    managed.models = undefined;
    managed.auth = undefined;
  });

  /** Refuses `refused`, takes a ChatGPT renewal token once and only a renewed token. */
  const provider =
    (refused: string): typeof fetch =>
    async (input, init) => {
      if (!/\/(?:responses|messages|completions)$/u.test(String(input))) {
        const renewal = String(init?.body).includes("first-renewal");
        return renewal && !asked.some(([, credential]) => credential === "Bearer second-token")
          ? Response.json({
              access_token: "second-token",
              refresh_token: "second-renewal",
              expires_in: 3600,
            })
          : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const { model, stream } = JSON.parse(String(init?.body)) as {
        model: string;
        stream?: boolean;
      };
      const credential = new Headers(init?.headers).get("authorization");
      asked.push([model, credential]);
      if (credential === "Bearer first-token")
        return Response.json({ detail: "Unauthorized" }, { status: 401 });
      if (model === refused)
        return Response.json(
          { error: { message: "no access", type: "x", param: null, code: "model_not_found" } },
          { status: 404 },
        );
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (stream !== true)
        return Response.json({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "hi", annotations: [] }],
            },
          ],
          choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
          usage,
        });
      const events = [
        { type: "response.output_text.delta", delta: "hi" },
        { type: "response.completed", response: { usage } },
      ];
      return new Response(
        `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    };
  const resolve = async (model: string, before: string | undefined, more: object = {}) => {
    const resolved = await resolveAutoModelBackend(
      { vendor: "openai", model, env, fetch: provider(model), ...more },
      {
        before,
        notice: (line) => void lines.push(line),
        refused: () => {
          refusedNow += 1;
        },
      },
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    return resolved.provider;
  };
  const ask = async (given: ModelProvider) =>
    (await given.generate({ messages: [{ role: "user", content: "hi" }] } as never)).content;

  it("answers the same request with the model before it, says so once, and the next chat knows", async () => {
    env.OPENAI_API_KEY = "test";
    const given = await resolve(SOL, "gpt-5.5");
    expect(await ask(given)).toBe("hi");
    expect(await ask(given)).toBe("hi");
    expect(asked.map(([model]) => model)).toEqual([SOL, "gpt-5.5", "gpt-5.5"]);
    expect(lines).toEqual([
      `${SOL} is not available to this OpenAI account; /model auto goes on with gpt-5.5. To choose another: /model`,
    ]);
    expect(refusedNow).toBe(1);
    const refused = createAutoModelRefusals(env).all();
    expect(refused).toEqual(new Set([`openai:${SOL}`]));
    expect(pick(candidateOf("openai"), "frontier", { refused }).model).toBe("gpt-5.5");
  });

  it("has the input that a default model has, since nobody named it", async () => {
    env.OPENAI_API_KEY = "test";
    for (const model of [SOL, LUNA])
      expect(modelContextWindow(await resolve(model, undefined)).tokens).toBe(272_000);
  });

  const HARD = `${QUESTIONS.frontier}\n`;
  it.each([
    ["the full screen", "--model auto"],
    ["a line chat", "--model auto"],
    ["a line chat", "/model auto"],
  ])("%s that starts on the default answers a hard question with the hard one before it (%s)", async (where, how) => {
    env.OPENAI_API_KEY = "test";
    vi.stubGlobal("fetch", provider(SOL));
    const workspace = path.join(home, "project");
    mkdirSync(workspace);
    const args = ["--no-society-auto", ...(how === "--model auto" ? ["--model", "auto"] : ["--backend", "openai"])];
    let said = "";
    if (where === "a line chat") {
      await chatCommand(["--no-tui", "--trust-directory", "trusted", ...args], {
        isTty: false,
        workspace,
        env,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        stdout: { write: (text: string) => ((said += text), true) } as never,
        stdin: (async function* () {
          if (how !== "--model auto") yield `${how}\n`;
          yield HARD;
          yield "/exit\n";
        })() as never,
      });
    } else {
      let busy = true;
      const controller = createLiveTuiController({ args, workspaceRoot: workspace, io: { env } });
      await controller.start({
        onMessage: ({ text }: { readonly text: string }) => (said += `\n${text}`),
        onStreamDelta: (text: string) => (said += text),
        onStatus: (status: { readonly busy?: boolean }) => (busy = status.busy ?? busy),
        ...Object.fromEntries(
          ["StreamEnd", "Tool", "Thinking", "Approval", "ModelOptions", "Exit"].map((name) => [`on${name}`, () => {}]),
        ),
      } as unknown as Parameters<typeof controller.start>[0]);
      controller.submit(HARD.trim());
      await vi.waitFor(() => expect([asked.length > 1, busy]).toEqual([true, false]), 40_000);
      await controller.stop?.();
    }
    vi.unstubAllGlobals();
    expect([...new Set(asked.map(([model]) => model))], said).toEqual([SOL, "gpt-5.5"]);
    expect(said).toContain("/model auto goes on with gpt-5.5");
  }, 90_000);

  it("the default goes on with the default before it, as at a start", async () => {
    env.OPENAI_API_KEY = "test";
    expect(await ask(await resolve(SOL, undefined))).toBe("hi");
    expect(asked.map(([model]) => model)).toEqual([SOL, "gpt-4o"]);
    expect(refusedNow).toBe(1);
  });

  it("asks for no model that the managed settings do not allow", async () => {
    env.OPENAI_API_KEY = "test";
    managed.models = { allowlist: [SOL] };
    await expect(resolve(SOL, "gpt-5.5").then(ask)).rejects.toThrow("no access");
    expect(asked.map(([model]) => model)).toEqual([SOL]);
  });

  const signedIn = async () => {
    const store = new OmegaConnectStore({ dir: home, env });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("first-token", "test"),
      refreshToken: new RedactedSecret("first-renewal", "test"),
      source: "login",
      meta: { chatgptAccountId: "acct_test" },
    });
    return store;
  };

  it("the full screen asks once for the default model that a ChatGPT sign-in does not have, and not at the next question", async () => {
    await signedIn();
    vi.stubGlobal("fetch", provider(LUNA));
    const workspace = path.join(home, "project");
    mkdirSync(workspace);
    let said = "";
    let busy = true;
    const controller = createLiveTuiController({ args: ["--no-society-auto", "--model", "auto"], workspaceRoot: workspace, io: { env } });
    await controller.start({
      onMessage: ({ text }: { readonly text: string }) => (said += `\n${text}`),
      onStatus: (status: { readonly busy?: boolean }) => (busy = status.busy ?? busy),
      ...Object.fromEntries(
        ["StreamDelta", "StreamEnd", "Tool", "Thinking", "Approval", "ModelOptions", "Exit"].map((name) => [`on${name}`, () => {}]),
      ),
    } as unknown as Parameters<typeof controller.start>[0]);
    const answered = () => asked.filter(([model]) => model !== LUNA).length;
    for (const questions of [1, 2]) {
      controller.submit(QUESTIONS.balanced);
      await vi.waitFor(() => expect([answered(), busy]).toEqual([questions, false]), 40_000);
    }
    await controller.stop?.();
    vi.unstubAllGlobals();
    const models = asked.filter(([, credential]) => credential === "Bearer second-token").map(([model]) => model);
    expect(models, said).toEqual([LUNA, SOL, SOL]);
    expect(said.split("is not enabled for this ChatGPT account")).toHaveLength(2);
  }, 90_000);

  it("the key that company rules put in place of a sign-in pays for both, and is named once", async () => {
    env.OPENAI_API_KEY = "test";
    managed.auth = { allowedLoginMethods: ["api-key"] };
    const said: string[] = [];
    const onKeyInsteadOfSignIn = (line: string) => void said.push(line);
    const store = await signedIn();
    expect(await ask(await resolve(SOL, "gpt-5.5", { store, onKeyInsteadOfSignIn }))).toBe("hi");
    expect(asked).toEqual([
      [SOL, "Bearer test"],
      ["gpt-5.5", "Bearer test"],
    ]);
    expect(said).toHaveLength(1);
  });

  it("a ChatGPT sign-in renews its token once, and only this chat remembers", async () => {
    const store = await signedIn();
    const given = wrapCliModelRetry(await resolve(LUNA, "gpt-5.6-luna", { store }), {});
    expect(await ask(given)).toBe("hi");
    expect(asked).toEqual([
      [LUNA, "Bearer first-token"],
      [LUNA, "Bearer second-token"],
      ["gpt-5.6-luna", "Bearer second-token"],
    ]);
    expect(lines).toEqual([
      `${LUNA} is not available to this ChatGPT account; /model auto goes on with gpt-5.6-luna. To choose another: /model`,
    ]);
    expect(refusedNow).toBe(1);
    expect(createAutoModelRefusals(env).all()).toEqual(new Set());
  });
});
