import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent,
  createOmega,
  InMemoryTraceSink,
  modelContextWindow,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapCliModelRetry } from "../backend-provider.js";
import { CONNECT_VENDORS } from "../connect/backend.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { createChatHardBudgetController } from "./hard-budget.js";
import {
  onPreviousDefault,
  resolveDefaultConnectBackend,
  resolveGatewayDefault,
  wrapEachDefault,
} from "./previous-default-model.js";
import { defaultModelIn190, oldDefaultModel } from "./old-default-models.js";
import { startModel } from "./start-default-model.js";
import { priceChatTurn } from "./turn-cost.js";

/** The managed settings of the machine; the file itself has to belong to root. */
const managed = vi.hoisted(() => ({
  models: undefined as { allowlist?: string[]; denylist?: string[] } | undefined,
}));
vi.mock("./managed-settings.js", async (original) => ({
  ...(await original<typeof import("./managed-settings.js")>()),
  loadManagedSettings: () => ({
    active: managed.models !== undefined,
    settings: managed.models === undefined ? {} : { models: managed.models },
    errors: [],
  }),
}));

const anthropicError = (type: string, message: string) =>
  JSON.stringify({ type: "error", error: { type, message }, request_id: "req_test" });
const openAiError = (code: string | null, message: string, type = "invalid_request_error") =>
  JSON.stringify({ error: { message, type, param: null, code } });

/** The refusals as the providers' pages print them, read 2026-12-23. */
const RETENTION = {
  // https://platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements
  status: 400,
  body: anthropicError(
    "invalid_request_error",
    "In order to access this model, your organization or workspace must have data retention enabled.",
  ),
};
const REFUSALS: readonly [
  vendor: ConnectVendor,
  previous: string,
  refusal: { status: number; body: string },
][] = [
  ["anthropic", "claude-opus-5-5", RETENTION],
  // The same page: "A 404 can also mean that you don't have access to the model"; https://platform.claude.com/docs/en/api/errors
  [
    "anthropic",
    "claude-opus-5-5",
    { status: 404, body: anthropicError("not_found_error", "model: claude-opus-5-6") },
  ],
  // https://developers.openai.com/api/docs/guides/error-codes
  [
    "openai",
    "gpt-4o",
    {
      status: 404,
      body: openAiError(
        "model_not_found",
        "The model does not exist or you do not have access to it.",
      ),
    },
  ],
  // A project that may not use the model: https://community.openai.com/t/989589 and https://community.openai.com/t/1371814
  [
    "openai",
    "gpt-4o",
    {
      status: 403,
      body: openAiError(
        "model_not_found",
        "Project `proj_1` does not have access to model `gpt-6.2-sol`",
      ),
    },
  ],
  // https://www.alibabacloud.com/help/en/model-studio/error-code
  [
    "qwen",
    "qwen-max",
    { status: 403, body: openAiError("Model.AccessDenied", "Model access denied.") },
  ],
  // https://docs.z.ai/api-reference/api-code
  [
    "zai",
    "glm-4.6",
    { status: 400, body: JSON.stringify({ error: { code: "1211", message: "Unknown Model" } }) },
  ],
  // https://creator.poe.com/docs/external-applications/openai-compatible-api
  [
    "poe",
    "Claude-Sonnet-4.5",
    { status: 404, body: openAiError(null, "Model not found", "not_found_error") },
  ],
  // https://openrouter.ai/docs/api/reference/errors-and-debugging
  [
    "openrouter",
    "openai/gpt-4o-mini",
    {
      status: 404,
      body: JSON.stringify({
        error: { code: 404, message: "Not found", metadata: { error_type: "not_found" } },
      }),
    },
  ],
];

const TOKENS = { input: 12, output: 3 };
function answer(url: string, model: string): Response {
  const usage = { input_tokens: TOKENS.input, output_tokens: TOKENS.output };
  if (url.endsWith("/messages"))
    return Response.json({
      id: "m",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "hi" }],
      stop_reason: "end_turn",
      usage,
    });
  if (url.endsWith("/responses"))
    return Response.json({
      id: "r",
      object: "response",
      status: "completed",
      model,
      output: [
        {
          type: "message",
          id: "i",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "hi", annotations: [] }],
        },
      ],
      usage,
    });
  return Response.json({
    id: "c",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: TOKENS.input, completion_tokens: TOKENS.output },
  });
}

describe("a default model that the provider refuses for this account", () => {
  let home: string;
  let sent: Record<string, unknown>[];
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T12:00:00Z") }); // before the old models end
    home = mkdtempSync(path.join(tmpdir(), "omega-previous-default-"));
    sent = [];
    lines = [];
    managed.models = undefined;
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  /** `vendor` as a start resolves it, on a provider that refuses the models of `refused` with `refusal`. */
  const connect = async (
    vendor: ConnectVendor,
    refusal: { status: number; body: string },
    options: { model?: string; env?: Record<string, string>; refused?: string[] } = {},
  ): Promise<ModelProvider> => {
    const refused = options.refused ?? [VENDOR_PROFILES[vendor].defaultModel];
    const resolved = await resolveDefaultConnectBackend(
      {
        vendor,
        ...(options.model !== undefined ? { model: options.model } : {}),
        env: { OMEGA_HOME: home, [VENDOR_PROFILES[vendor].apiKeyEnv]: "test", ...options.env },
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          sent.push(body);
          return refused.includes(String(body.model))
            ? new Response(refusal.body, {
                status: refusal.status,
                headers: { "content-type": "application/json" },
              })
            : answer(String(input), String(body.model));
        }) as typeof fetch,
      },
      (line) => void lines.push(line),
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    return resolved.provider;
  };
  const ask = (provider: ModelProvider, more: object = {}) =>
    provider.generate({ messages: [{ role: "user", content: "hi" }], ...more } as never);
  const models = () => sent.map((body) => body.model);

  it.each(REFUSALS)(
    "%s: goes on once with %s, says so and remembers it",
    async (vendor, previous, refusal) => {
      const { defaultModel, label } = VENDOR_PROFILES[vendor];
      const provider = await connect(vendor, refusal);
      expect(provider.route?.modelId).toBe(defaultModel);
      expect((await ask(provider)).content).toBe("hi");
      expect(provider.route?.modelId).toBe(previous);
      await ask(provider);
      expect(models()).toEqual([defaultModel, previous, previous]);
      expect(lines).toEqual([
        `${defaultModel} is not available to this ${label} account; using ${previous}, the default before it. To choose another: --model or /model`,
      ]);
      await ask(await connect(vendor, refusal)); // the next start
      expect(models().slice(3)).toEqual([previous]);
      expect(lines).toHaveLength(1);
    },
  );

  it("Apertis: asks for the new model over the Responses API, with tools and reasoning, and for the one before it as ever", async () => {
    const more = {
      agent: { id: "a", name: "a", instructions: "x", model: "gpt-6-luna", temperature: 0.2 },
      tools: [{ name: "look", description: "Look.", inputSchema: { type: "object", properties: {} } }],
      maxOutputTokens: 500,
      reasoningEffort: "high",
    };
    // https://docs.apertis.ai/help/error-codes#model_not_found
    const refusal = { status: 404, body: openAiError("model_not_found", "The model 'gpt-6-luna' does not exist") };
    expect((await ask(await connect("apertis", refusal, { refused: [] }), more)).content).toBe("hi");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ model: "gpt-6-luna", reasoning: { effort: "high" }, max_output_tokens: 500 });
    expect(sent[0]!.tools).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("temperature");

    sent.length = 0;
    const provider = await connect("apertis", refusal);
    expect((await ask(provider, { ...more, reasoningEffort: undefined })).content).toBe("hi");
    await ask(provider, more);
    const [, overChat, earlier] = sent as Record<string, unknown>[];
    expect(models()).toEqual(["gpt-6-luna", "gpt-6-luna", "gpt-4o-mini", "gpt-4o-mini"]);
    expect(overChat).toMatchObject({ reasoning_effort: "none" }); // it cannot tell a missing model from a missing API
    expect(earlier).toMatchObject({ max_tokens: 500 });
    expect(earlier).not.toHaveProperty("reasoning_effort");
    expect(lines).toEqual([expect.stringContaining("gpt-6-luna is not available to this Apertis account; using gpt-4o-mini")]);
    await ask(await connect("apertis", refusal)); // the next start
    expect(models().slice(4)).toEqual(["gpt-4o-mini"]);
  });

  it.each([
    [400, anthropicError("invalid_request_error", "max_tokens: must be at least 1")],
    [401, anthropicError("authentication_error", "invalid x-api-key")],
    [402, anthropicError("billing_error", "Your credit balance is too low.")],
    [
      403,
      anthropicError(
        "permission_error",
        "Your API key does not have permission to use the specified resource.",
      ),
    ],
    [429, anthropicError("rate_limit_error", "This request would exceed your rate limit.")],
    [500, anthropicError("api_error", "Internal server error")],
  ])("an answer %i for another reason goes to the person as it is", async (status, body) => {
    const provider = await connect("anthropic", { status, body });
    await expect(ask(provider)).rejects.toThrow(String(status));
    expect(new Set(models())).toEqual(new Set(["claude-opus-5-6"]));
    expect(lines).toEqual([]);
  });

  it.each([
    [
      "unsupported_country_region_territory",
      "Country, region, or territory not supported",
      "request_forbidden",
    ],
    [
      "billing_not_active",
      "Your account is not active, please check your billing details on our website.",
      "billing_not_active",
    ],
    [
      null,
      "You have insufficient permissions for this operation. Missing scopes: model.request.",
      "invalid_request_error",
    ],
  ])("OpenAI's 403 %s goes to the person as it is", async (code, message, type) => {
    const provider = await connect("openai", {
      status: 403,
      body: openAiError(code, message, type),
    });
    await expect(ask(provider)).rejects.toThrow(message);
    expect(new Set(models())).toEqual(new Set(["gpt-6.2-sol"]));
    expect(lines).toEqual([]);
  });

  describe("managed settings that do not allow the new default", () => {
    // Every provider whose default changed since 1.9.0 and that still serves the one before. ChatGPT needs a stored sign-in.
    const changed = CONNECT_VENDORS.flatMap((vendor) => {
      const before = defaultModelIn190(vendor);
      const works = before !== undefined && oldDefaultModel(vendor, before)?.ended === false;
      if (vendor === "openai-chatgpt") return [];
      return works ? [[vendor, before] as const] : [];
    });

    it.each(changed)(
      "%s starts on %s when that one is allowed, and says so once",
      async (vendor, before) => {
        const { defaultModel } = VENDOR_PROFILES[vendor];
        for (const models of [{ allowlist: [before] }, { denylist: [defaultModel] }]) {
          managed.models = models;
          await ask(await connect(vendor, RETENTION, { refused: [] }));
          expect(startModel(vendor, "apiKey", {})).toBe(before);
        }
        expect(sent.map((body) => body.model)).toEqual([before, before]);
        expect(lines).toEqual([
          `${defaultModel} is not allowed by the managed settings of this machine; using ${before}, the default before it. To choose another: --model or /model`,
        ]);
        managed.models = undefined; // allowed again
        await ask(await connect(vendor, RETENTION, { refused: [] }));
        expect(models().at(-1)).toBe(defaultModel);
      },
    );

    it("keeps the default when the one before it is not allowed either, so the start is refused as before", async () => {
      managed.models = { allowlist: ["another-model"] };
      const provider = await connect("openai", RETENTION, { refused: [] });
      expect(provider.route?.modelId).toBe("gpt-6.2-sol");
      expect(lines).toEqual([]);
    });

    it("keeps a model that a person named, also when it is not allowed", async () => {
      managed.models = { allowlist: ["gpt-4o"] };
      const provider = await connect("openai", RETENTION, { model: "gpt-6.2-sol", refused: [] });
      expect(provider.route?.modelId).toBe("gpt-6.2-sol");
      expect(lines).toEqual([]);
    });
  });

  it("a model that a person named is never replaced", async () => {
    for (const named of [
      { model: "claude-opus-5-6" },
      { env: { OMEGA_ANTHROPIC_MODEL: "claude-opus-5-6" } },
    ])
      await expect(ask(await connect("anthropic", RETENTION, named))).rejects.toThrow(
        "data retention",
      );
    expect(models()).toEqual(["claude-opus-5-6", "claude-opus-5-6"]);
    expect(lines).toEqual([]);
  });

  it.each([
    ["openai", "OPENAI_BASE_URL", "http://127.0.0.1:4000/v1", "gpt-4o"],
    ["openai", "OPENAI_BASE_URL", "https://api.openai.com/v1", "gpt-6.2-sol"],
    ["openai", "OPENAI_BASE_URL", "https://eu.api.openai.com/v1", "gpt-6.2-sol"],
    ["anthropic", "ANTHROPIC_BASE_URL", "http://127.0.0.1:4000", "claude-opus-5-5"],
    ["anthropic", "ANTHROPIC_BASE_URL", "https://api.anthropic.com", "claude-opus-5-6"],
  ] as const)("%s with %s=%s starts on %s", async (vendor, variable, address, model) => {
    await ask(await connect(vendor, RETENTION, { env: { [variable]: address }, refused: [] }));
    expect(models()).toEqual([model]);
    expect(startModel(vendor, "apiKey", { [variable]: address })).toBe(model);
    expect(lines).toEqual([]);
  });

  it("an own address keeps its default after OpenAI has ended that model", async () => {
    vi.setSystemTime(new Date("2027-01-14T00:00:00Z"));
    const own = { OPENAI_BASE_URL: "http://127.0.0.1:4000/v1" };
    await ask(await connect("openai", RETENTION, { env: own, refused: [] }));
    await ask(await connect("openai", RETENTION, { refused: [] })); // OpenAI itself
    expect(models()).toEqual(["gpt-4o", "gpt-6.2-sol"]);
    expect(lines).toEqual([]);
  });

  it("when the previous default is refused too, the person reads the refusal of the default", async () => {
    const both = ["claude-opus-5-6", "claude-opus-5-5"];
    await expect(ask(await connect("anthropic", RETENTION, { refused: both }))).rejects.toThrow(
      "data retention",
    );
    expect(models()).toEqual(both);
    expect(lines).toEqual([]);
  });

  it("an answer that has begun is not asked for again", async () => {
    const seen: string[] = [];
    const provider = wrapEachDefault(await connect("anthropic", RETENTION), (each) => ({
      ...each,
      async *stream(): AsyncIterable<ModelStreamEvent> {
        seen.push(each.id);
        yield { kind: "model.stream.delta", content: "h" };
        throw Object.assign(new Error(`HTTP 400 ${RETENTION.body}`), { status: 400 });
      },
    }));
    await expect(
      (async () => {
        for await (const _ of provider.stream!({ messages: [] } as never));
      })(),
    ).rejects.toThrow("data retention");
    expect(seen).toEqual(["claude-opus-5-6"]);
  });

  it("a default model is given no longer prompt than its list price covers; a named one keeps its window", async () => {
    for (const vendor of CONNECT_VENDORS) {
      const provider = await connect(vendor, RETENTION, { refused: [] }).catch(() => undefined);
      const window = provider === undefined ? undefined : modelContextWindow(provider);
      if (provider === undefined || window === undefined) continue;
      const usd = (inputTokens: number) =>
        priceChatTurn({
          providerId: provider.id,
          route: provider.route,
          usage: { inputTokens, outputTokens: 0 },
          call: {},
        })?.usd ?? 0;
      expect([vendor, usd(window.tokens)]).toEqual([
        vendor,
        expect.closeTo(usd(1) * window.tokens, 9),
      ]);
    }
    const named = await connect("openai", RETENTION, { model: "gpt-6.2-sol", refused: [] });
    expect(named.limits?.inputTokens).toBeUndefined(); // as in 1.9.0
  });

  it.each([[[]], [undefined]])(
    "the trace tells what the default does not take (refused: %j)",
    async (refused) => {
      const inner = await connect("anthropic", RETENTION, refused !== undefined ? { refused } : {});
      const provider = wrapCliModelRetry(inner, {});
      const trace = new InMemoryTraceSink();
      const spec = agent({
        id: "a",
        name: "A",
        instructions: "Answer.",
        model: provider.id,
        temperature: 0.2,
      });
      const omega = createOmega({ streaming: "off", trace, providers: [provider], agents: [spec] });
      for (const input of ["one", "two"]) await omega.runtime.run(omega.getAgent("a"), { input });
      const requested = trace.events.filter((event) => event.kind === "model.requested");
      expect(requested).toHaveLength(2);
      for (const event of requested)
        expect(event.data.appliedDefaults).toMatchObject({
          provider: "anthropic",
          notSent: ["temperature"],
        });
      expect(sent.some((body) => "temperature" in body)).toBe(false);
    },
  );

  it("the request and the budget are those of the model that answers", async () => {
    const [, , refusal] = REFUSALS[2]!;
    const inner = await connect("openai", refusal);
    expect(inner.limits?.inputTokens?.value).toBe(272_000);
    let context = { providerId: inner.id, model: inner.id };
    onPreviousDefault(
      inner,
      (next) => (context = { providerId: next.provider.id, model: next.model }),
    );
    const budget = createChatHardBudgetController({ budgetUsd: 1, getContext: () => context });
    const provider = budget.wrapProvider(wrapCliModelRetry(inner, {}));
    await ask(provider, { reasoningEffort: "medium" });
    expect(sent[1]).toMatchObject({ model: "gpt-4o" });
    expect(JSON.stringify(sent[1])).not.toContain("effort");
    // gpt-4o: $2.50 and $10 per million tokens; gpt-6.2-sol would be $2 and $10.
    expect(budget.spentUsd()).toBeCloseTo((12 * 2.5 + 3 * 10) / 1e6, 12);
  });

  describe("on the Future AGI gateway", () => {
    const NOT_FOUND = openAiError(
      "model_not_found",
      "The model does not exist or you do not have access to it.",
    );
    const start = (address = "https://gateway.futureagi.com/v1", env: NodeJS.ProcessEnv = {}) =>
      resolveGatewayDefault(
        { OMEGA_HOME: home, OMEGA_MODEL_BASE_URL: address, ...env },
        (line) => void lines.push(line),
        (model) =>
          ({
            id: model,
            async generate() {
              sent.push({ model });
              if (model === "openai/gpt-6-luna")
                throw Object.assign(new Error(`HTTP 404 ${NOT_FOUND}`), { status: 404 });
              return { content: "hi" };
            },
          }) as unknown as ModelProvider,
      );

    it("goes on once with the small model before it, says so and remembers it", async () => {
      const { model, provider } = start();
      expect(model).toBe("openai/gpt-6-luna");
      expect((await ask(provider)).content).toBe("hi");
      expect(models()).toEqual(["openai/gpt-6-luna", "openai/gpt-4o-mini"]);
      expect(lines).toEqual([
        "openai/gpt-6-luna is not available to this Future AGI gateway account; using openai/gpt-4o-mini, the default before it. To choose another: --model or /model",
      ]);
      expect(start().model).toBe("openai/gpt-4o-mini"); // the next start
    });

    it("starts on the small model before it when the managed settings allow only that one, and says so once", () => {
      managed.models = { allowlist: ["openai/gpt-4o-mini"] };
      expect([start().model, start().model]).toEqual(["openai/gpt-4o-mini", "openai/gpt-4o-mini"]);
      expect(lines).toEqual([
        "openai/gpt-6-luna is not allowed by the managed settings of this machine; using openai/gpt-4o-mini, the default before it. To choose another: --model or /model",
      ]);
      managed.models = { allowlist: ["another-model"] };
      expect(start().model).toBe("openai/gpt-6-luna"); // refused as before
    });

    it.each([
      [
        "an address of the person's own",
        "2027-01-13T23:59:00Z",
        "http://127.0.0.1:4000/v1",
        "openai/gpt-5-mini",
      ],
      [
        "the same on the day OpenAI ends the old model",
        "2027-01-14T00:00:00Z",
        "http://127.0.0.1:4000/v1",
        "openai/gpt-5-mini",
      ],
      [
        "an address that only looks like ours",
        "2027-01-13T23:59:00Z",
        "https://futureagi.com.example/v1",
        "openai/gpt-5-mini",
      ],
    ])("%s starts on the right model", (_name, now, address, model) => {
      vi.setSystemTime(new Date(now));
      expect(start(address).model).toBe(model);
      expect(lines).toEqual([]);
    });

    it("leaves the model of 1.9.0 at an address of the person's own when the managed settings do not allow it", () => {
      managed.models = { allowlist: ["openai/gpt-4o-mini"] };
      expect(start("http://127.0.0.1:4000/v1").model).toBe("openai/gpt-4o-mini");
      managed.models = { allowlist: ["openai/gpt-6-luna"] };
      expect(start("http://127.0.0.1:4000/v1").model).toBe("openai/gpt-6-luna");
    });
  });
});
