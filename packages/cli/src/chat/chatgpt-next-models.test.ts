import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { wrapCliModelRetry } from "../backend-provider.js";
import { codexOfferedModels, codexSupportedModels } from "../connect/codex-models.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { type ConnectVendor, OmegaConnectStore } from "../connect/store.js";
import { resolveOsServeProvider } from "../os-serve-provider.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";
import { onPreviousDefault, resolveDefaultConnectBackend } from "./previous-default-model.js";
import { createProfile, profileConnectStore, setActiveProfile } from "./profiles.js";

const LUNA = "gpt-6-luna";
const SOL = "gpt-6.2-sol";
const TERRA = "gpt-6.1-terra";
const OLD = "gpt-5.6-terra";

const sentence = (model: string) =>
  `The '${model}' model is not supported when using Codex with a ChatGPT account.`;
/** The answers of the ChatGPT address, as github.com/openai/codex/issues/14190 and /64241 print them. */
const PLAIN = (model: string) => ({ status: 400, body: { detail: sentence(model) } });
const CODED = (model: string) => ({
  status: 400,
  body: {
    type: "error",
    status: 400,
    error: {
      type: "invalid_request_error",
      message: sentence(model),
      code: "model_not_found",
      subreason: "model_not_in_accessible_catalog",
    },
  },
});
const MISSING = (model: string) => ({
  status: 404,
  body: {
    error: {
      message: `The model \`${model}\` does not exist or you do not have access to it.`,
      type: "invalid_request_error",
      param: null,
      code: "model_not_found",
    },
  },
});

describe("a ChatGPT sign-in whose workspace does not have the default model", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let asked: [model: string, token: string | null][];
  let lines: string[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-chatgpt-next-"));
    env = { OMEGA_HOME: home, HOME: home, CODEX_HOME: path.join(home, "codex") };
    asked = [];
    lines = [];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const store = () => new OmegaConnectStore({ dir: home, env });
  const signIn = (vendor: ConnectVendor = "openai") =>
    store().setCredential({
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret("first-token", "test"),
      refreshToken: new RedactedSecret("first-renewal", "test"),
      source: "login",
      meta: { chatgptAccountId: "acct_test" },
    });

  /** OpenAI: refuses the models of `refused`, takes a renewal token once, and a token until `expired`. */
  const openAi = (
    refused: readonly string[],
    refusal: (model: string) => { status: number; body: unknown } = PLAIN,
    expired: string[] = [],
  ) => {
    const renewals = ["first-renewal"];
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith("/responses")) {
        const used = renewals.indexOf(
          new URLSearchParams(String(init?.body)).get("refresh_token") ??
            JSON.parse(String(init?.body)).refresh_token,
        );
        if (used === -1) return Response.json({ error: "invalid_grant" }, { status: 400 });
        renewals.splice(used, 1, "second-renewal");
        return Response.json({
          access_token: "second-token",
          refresh_token: "second-renewal",
          expires_in: 3600,
        });
      }
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      const token = new Headers(init?.headers).get("authorization");
      asked.push([model, token]);
      if (expired.some((old) => token === `Bearer ${old}`))
        return Response.json({ detail: "Unauthorized" }, { status: 401 });
      if (refused.includes(model)) {
        const { status, body } = refusal(model);
        return Response.json(body, { status });
      }
      return new Response(
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\ndata: ${JSON.stringify(
          {
            type: "response.completed",
            response: { usage: { input_tokens: 1, output_tokens: 1 } },
          },
        )}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;
  };

  const start = async (
    fetch: typeof globalThis.fetch,
    more: { model?: string; vendor?: ConnectVendor; env?: NodeJS.ProcessEnv; once?: boolean } = {},
  ): Promise<ModelProvider> => {
    const resolved = await resolveDefaultConnectBackend(
      {
        vendor: more.vendor ?? "openai",
        store: store(),
        env: { ...env, ...more.env },
        fetch,
        ...(more.model !== undefined ? { model: more.model } : {}),
      },
      (line) => void lines.push(line),
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    return more.once ? resolved.provider : wrapCliModelRetry(resolved.provider, {});
  };
  const ask = (provider: ModelProvider) =>
    provider.generate({ messages: [{ role: "user", content: "hi" }] } as never);
  const models = () => asked.map(([model]) => model);
  const using = (model: string) =>
    `${LUNA} is not enabled for this ChatGPT account; using ${model}. In a ChatGPT workspace an administrator can enable it. To choose another: --model or /model`;

  it.each([
    ["the plain sentence", PLAIN],
    ["the sentence with a code", CODED],
    ["a model that is not there", MISSING],
  ])("answers with the next model and says so once: %s", async (_name, refusal) => {
    await signIn();
    const provider = await start(openAi([LUNA], refusal));
    expect((await ask(provider)).content).toBe("hi");
    await ask(provider);
    expect(models()).toEqual([LUNA, SOL, SOL]);
    expect(lines).toEqual([using(SOL)]);
    expect(provider.route?.modelId).toBe(SOL);
    // An administrator can enable the default any day: the next start asks for it again.
    await ask(await start(openAi([])));
    expect(models().at(-1)).toBe(LUNA);
  });

  it("goes on to the model the workspace has, down to the default of 1.9.0", async () => {
    await signIn();
    for (const [refused, answers] of [
      [[LUNA, SOL], TERRA],
      [[LUNA, SOL, TERRA], OLD],
    ] as const) {
      asked = [];
      lines = [];
      const provider = await start(openAi(refused));
      const told: string[] = [];
      onPreviousDefault(provider, (next) => void told.push(next.model));
      const seen: string[] = [];
      for await (const event of provider.stream!({
        messages: [{ role: "user", content: "hi" }],
      } as never))
        seen.push(event.kind);
      await ask(provider);
      expect(seen).toContain("model.stream.delta");
      expect(models()).toEqual([...refused, answers, answers]);
      expect(lines).toEqual([using(answers)]);
      expect(provider.route?.modelId).toBe(answers);
    }
  });

  it("names every model and what to do when the workspace has none of them", async () => {
    await signIn();
    const all = [LUNA, SOL, TERRA, OLD];
    const provider = await start(openAi(all));
    await expect(ask(provider)).rejects.toThrow(sentence(LUNA));
    await expect(ask(provider)).rejects.toThrow(sentence(LUNA));
    expect(models()).toEqual([...all, ...all]);
    expect(lines).toEqual([
      `None of ${all.join(", ")} is enabled for this ChatGPT account. In a ChatGPT workspace, ask an administrator to enable one of them. To choose another: --model or /model`,
    ]);
  });

  it("keeps the sign-in when the refused request renewed it", async () => {
    await signIn();
    const provider = await start(openAi([LUNA], PLAIN, ["first-token"]));
    expect((await ask(provider)).content).toBe("hi");
    expect(asked).toEqual([
      [LUNA, "Bearer first-token"],
      [LUNA, "Bearer second-token"],
      [SOL, "Bearer second-token"],
    ]);
  });

  it("never takes a key in place of a sign-in that was removed during the refused request", async () => {
    await signIn();
    const key = ["sk", "test", "fromenv"].join("-");
    const answers = openAi([LUNA]);
    const provider = await start(
      async (input, init) => {
        const answer = await answers(input, init);
        await store().clearCredential("openai");
        return answer;
      },
      { env: { OPENAI_API_KEY: key } },
    );
    await ask(provider).catch(() => {});
    expect(asked[0]).toEqual([LUNA, "Bearer first-token"]);
    expect(asked.map(([, token]) => token)).not.toContain(`Bearer ${key}`);
  });

  it("never replaces a model a person named, an ended one included", async () => {
    await signIn();
    for (const model of [LUNA, OLD, "gpt-5.5"]) {
      asked = [];
      await expect(ask(await start(openAi([model]), { model }))).rejects.toThrow(sentence(model));
      expect(models()).toEqual([model]);
      await expect(
        ask(await start(openAi([model]), { env: { OMEGA_OPENAI_MODEL: model } })),
      ).rejects.toThrow(sentence(model));
      expect((await ask(await start(openAi([]), { model }))).content).toBe("hi");
    }
    expect(lines).toEqual([]);
  });

  it.each([
    [400, { detail: "Store must be set to false" }],
    [403, { detail: "Your workspace has disabled Codex." }],
    [429, { error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }],
  ])("an answer %i for another reason goes to the person as it is", async (status, body) => {
    await signIn();
    const provider = await start(
      openAi([LUNA], () => ({ status, body })),
      { once: true },
    );
    await expect(ask(provider)).rejects.toThrow(String(status));
    expect(new Set(models())).toEqual(new Set([LUNA]));
    expect(lines).toEqual([]);
  });

  it("does the same for token sharing, and never starts on the ended default", async () => {
    await signIn("openai-chatgpt");
    const provider = await start(openAi([LUNA], MISSING), { vendor: "openai-chatgpt" });
    expect((await ask(provider)).content).toBe("hi");
    expect(models()).toEqual([LUNA, SOL]);
  });

  it("leaves the default of an API key alone", async () => {
    const provider = await start(openAi([]), { env: { OPENAI_API_KEY: "test-key" } });
    expect(provider.route).toMatchObject({ endpointId: "api", modelId: SOL });
  });

  it("gives `resolveOsServeProvider` for `codex` the default, not on an ended model", async () => {
    await signIn();
    const served = await resolveOsServeProvider({ backend: "codex", env, fetch: openAi([]) });
    expect(served).toMatchObject({ ok: true, backend: "codex", model: LUNA });
  });

  describe("the default 1.9.0 saved at `omega login openai`", () => {
    const settings = () => path.join(home, "config.json");
    const begin = async (args: string[] = [], more: NodeJS.ProcessEnv = {}) => {
      const now = { ...env, ...more };
      const config = loadChatConfig(home, now);
      const told: string[] = [];
      const resolved = await resolveChatBackend(
        { env: now },
        augmentArgsWithConfig([...args], config),
        { config, onNotice: (line) => void told.push(line) },
      );
      return { model: resolved.ok ? resolved.model : resolved.message, told };
    };

    it("gives way to the default of a ChatGPT sign-in, with one line", async () => {
      await signIn();
      writeFileSync(settings(), JSON.stringify({ backend: "openai", model: OLD }));
      expect((await begin(["--model", OLD])).model).toBe(OLD);
      expect(await begin()).toEqual({
        model: LUNA,
        told: [`${OLD} has ended for ChatGPT accounts; using ${LUNA}. To choose another: /model`],
      });
      expect(JSON.parse(readFileSync(settings(), "utf8"))).not.toHaveProperty("model");
      expect((await begin()).told).toEqual([]);
    });

    it("stays for an API key, where OpenAI still serves it", async () => {
      writeFileSync(settings(), JSON.stringify({ backend: "openai", model: OLD }));
      const key = { OPENAI_API_KEY: "test-key" };
      expect((await begin([], key)).model).toBe(OLD);
      await signIn();
      const own = { ...key, OPENAI_BASE_URL: "http://127.0.0.1:4000/v1" };
      expect((await begin([], own)).model).toBe(OLD);
    });

    it("goes by the sign-in of the profile in use, not by that of another one", async () => {
      await signIn();
      createProfile({ name: "work", env });
      setActiveProfile(env, "work");
      await profileConnectStore(env).setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret("test-key", "test"),
        source: "login",
      });
      writeFileSync(settings(), JSON.stringify({ backend: "openai", model: OLD }));
      expect(loadChatConfig(home, env).model).toBe(OLD);
      setActiveProfile(env, "default");
      expect(loadChatConfig(home, env).model).toBeUndefined();
    });
  });

  it("offers the models OpenAI has for ChatGPT, and still takes an ended one", () => {
    const ended = ["gpt-5.5", "gpt-5.6-sol", OLD];
    expect(codexOfferedModels(env)).toEqual(
      expect.arrayContaining([LUNA, SOL, TERRA, "gpt-6.3-astra"]),
    );
    expect(codexOfferedModels(env).filter((model) => ended.includes(model))).toEqual([]);
    expect(codexSupportedModels(env)).toEqual(expect.arrayContaining(ended));
  });
});
