import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RedactedSecret } from "./redacted-secret.js";
import { afterAll, describe, expect, it } from "vitest";
import { insteadOfDefault } from "../chat/default-model-notice.js";
import { beginSignInWithNewest } from "../chat/newest-model-of-key.js";
import { resolveDefaultConnectBackend } from "../chat/previous-default-model.js";
import { startModel } from "../chat/start-default-model.js";
import { copilotModels } from "./copilot-models.js";
import { type ConnectCredential, OmegaConnectStore } from "./store.js";
import { DEFAULT_MODELS } from "./vendor-metadata.js";

/**
 * GitHub is a stand-in here: the lines of the list have the fields that public clients of Copilot read (github.com/anomalyco/opencode,
 * packages/core/src/github-copilot/models.ts, read 2026-12-26). No real account was asked.
 */
const scratch = mkdtempSync(path.join(tmpdir(), "omega-copilot-models-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const GITHUB_TOKEN = "gho-made-up";
const signedIn = (enterpriseHost?: string): ConnectCredential => ({
  vendor: "github-copilot",
  authMode: "oauth",
  secret: new RedactedSecret(GITHUB_TOKEN, "github-copilot-oauth"),
  source: "login",
  ...(enterpriseHost !== undefined ? { meta: { enterpriseHost } } : {}),
});

function computer(more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  mkdirSync(path.join(home, ".omega"));
  return { HOME: home, OMEGA_HOME: path.join(home, ".omega"), ...more };
}

const line = (id: string, more: object = {}, supports: object = { tool_calls: true }) => ({
  id,
  name: id,
  capabilities: { type: "chat", family: id, supports },
  policy: { state: "enabled" },
  supported_endpoints: ["/chat/completions", "/v1/messages"],
  ...more,
});
const RESPONSES = { supported_endpoints: ["/responses"] };

interface Asked {
  readonly url: string;
  readonly authorization: string;
  readonly model: string | undefined;
}

/** GitHub with these lines in its list. `refuses`: the models it does not give this account when a chat asks for them. */
function github(
  lines: readonly unknown[],
  { api, refuses = [] }: { readonly api?: string; readonly refuses?: readonly string[] } = {},
) {
  const asked: Asked[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const { model } = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as {
      readonly model?: string;
    };
    asked.push({
      url,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      model,
    });
    if (url.endsWith("/copilot_internal/v2/token"))
      return Response.json({
        token: "copilot-token",
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        ...(api !== undefined ? { endpoints: { api } } : {}),
      });
    if (url.endsWith("/models")) return Response.json({ data: lines });
    if (model === undefined || refuses.includes(model))
      return Response.json(
        {
          error: { message: "The requested model is not supported.", code: "model_not_supported" },
        },
        { status: 400 },
      );
    const message = { role: "assistant", content: `An answer from ${model}.` };
    return Response.json({
      id: "a",
      model,
      choices: [{ index: 0, finish_reason: "stop", message }],
    });
  };
  return { fetch, asked };
}

describe("the models of a Copilot account", () => {
  it("are those of its list that a chat can use", async () => {
    const { fetch } = github([
      line("claude-sonnet-5.6"),
      line("gpt-4o", { supported_endpoints: undefined, policy: undefined }),
      line("gpt-6.3-astra", RESPONSES),
      line("claude-opus-5.6", { policy: { state: "disabled" } }),
      line("text-embedding-3-small", { capabilities: { type: "embeddings" } }),
      line("gemini-4-hydrogen", {}, { tool_calls: false }),
      line("grok-4.7", {}, {}),
      line("claude-sonnet-5.6"),
      line("\u001b[31mred"),
      line("two words"),
      { name: "no id" },
      null,
      "gpt-5",
    ]);
    expect(await copilotModels(signedIn(), computer(), fetch)).toEqual([
      "claude-sonnet-5.6",
      "gpt-4o",
      "grok-4.7",
    ]);
  });

  it("are asked for with the token that GitHub gives for the sign-in, which itself goes to GitHub only", async () => {
    const { fetch, asked } = github([line("claude-sonnet-5.6")], {
      api: "https://api.business.githubcopilot.com",
    });
    await copilotModels(signedIn(), computer(), fetch);
    expect(asked.map(({ url, authorization }) => [url, authorization])).toEqual([
      ["https://api.github.com/copilot_internal/v2/token", `token ${GITHUB_TOKEN}`],
      ["https://api.business.githubcopilot.com/models", "Bearer copilot-token"],
    ]);
  });

  it("are asked for at the company's own GitHub", async () => {
    const { fetch, asked } = github([line("claude-sonnet-5.6")]);
    await copilotModels(signedIn("github.acme.example"), computer(), fetch);
    expect(asked.map(({ url }) => url)).toEqual([
      "https://api.github.acme.example/copilot_internal/v2/token",
      "https://copilot-api.github.acme.example/models",
    ]);
  });

  it("are unknown when GitHub refuses, gives nothing that can be read, or may not be asked", async () => {
    const answers: readonly (() => Response)[] = [
      () => new Response("{}", { status: 403 }),
      () => new Response("no list"),
      () => Response.json({ token: "copilot-token" }),
      () => Response.json({ token: "copilot-token", data: [line("gpt-6.3-astra", RESPONSES)] }),
    ];
    for (const answer of answers)
      expect(await copilotModels(signedIn(), computer(), async () => answer())).toBeUndefined();
    const nobody: typeof fetch = async () => {
      throw new Error("nobody may be asked here");
    };
    const offline = computer({ OMEGA_OFFLINE: "1" });
    expect(await copilotModels(signedIn(), offline, nobody)).toBeUndefined();
    const pasted: ConnectCredential = { ...signedIn(), authMode: "apiKey" };
    expect(await copilotModels(pasted, computer(), nobody)).toBeUndefined();
  });
});

describe("a Copilot sign-in begins", () => {
  const begin = async (lines: readonly unknown[], env = computer()) => {
    const { fetch } = github(lines);
    const model = await beginSignInWithNewest(signedIn(), env, fetch);
    return [model, startModel("github-copilot", "oauth", env)];
  };

  it("with the newest model of its list that a chat can use, and every later start takes it too", async () => {
    const lines = [line("gpt-9", RESPONSES), line("claude-sonnet-5.6"), line("claude-sonnet-9.1")];
    expect(await begin(lines)).toEqual(["claude-sonnet-9.1", "claude-sonnet-9.1"]);
  });

  it("with Omega's own default where the list has nothing newer", async () => {
    const lines = [line("claude-opus-5.6"), line("claude-sonnet-5.6"), line("claude-sonnet-5.5")];
    const standard = DEFAULT_MODELS["github-copilot"];
    expect(await begin(lines)).toEqual([standard, standard]);
  });

  it("with the best known of the others when the company has switched off all of one maker", async () => {
    const off = { policy: { state: "disabled" } };
    const lines = [line("claude-sonnet-5.6", off), line("grok-4.7"), line("gemini-4-hydrogen")];
    expect(await begin(lines)).toEqual(["gemini-4-hydrogen", "gemini-4-hydrogen"]);
  });

  it("with the default when the list can not be read, and with the model that a variable names", async () => {
    const standard = DEFAULT_MODELS["github-copilot"];
    expect(await begin([])).toEqual([undefined, standard]);
    const named = computer({ OMEGA_GITHUB_COPILOT_MODEL: "gpt-4o" });
    expect(await begin([line("claude-sonnet-9.1")], named)).toEqual([undefined, "gpt-4o"]);
  });

  it("without asking anybody for another account", async () => {
    const nobody: typeof fetch = async () => {
      throw new Error("nobody may be asked here");
    };
    const other: ConnectCredential = { ...signedIn(), vendor: "openai" };
    expect(await beginSignInWithNewest(other, computer(), nobody)).toBeUndefined();
    expect(await beginSignInWithNewest(undefined, computer(), nobody)).toBeUndefined();
  });
});

describe("a Copilot account that was signed in before", () => {
  const start = async (refuses: readonly string[]) => {
    const env = computer();
    const store = new OmegaConnectStore({ env });
    await store.setCredential(signedIn());
    const { fetch, asked } = github([line("gemini-4-hydrogen"), line("grok-4.7")], { refuses });
    const resolved = await resolveDefaultConnectBackend(
      { vendor: "github-copilot", store, env, fetch },
      () => undefined,
    );
    if (!resolved.ok) throw new Error(resolved.reason);
    const agent = { id: "a", name: "A", instructions: "", model: resolved.model };
    const messages = [{ role: "user" as const, content: "hello" }];
    const answer = await resolved.provider
      .generate({ agent, messages, tools: [], modalities: ["text"] })
      .catch((error: unknown) => error);
    return { env, asked, answer };
  };

  it("starts with the default of now", async () => {
    const { asked, answer } = await start([]);
    expect(answer).toMatchObject({ content: "An answer from claude-sonnet-5.6." });
    expect(asked.at(-1)).toMatchObject({ authorization: "Bearer copilot-token" });
  });

  it("goes on with gpt-4o where GitHub does not give it the new default", async () => {
    const { env, asked, answer } = await start(["claude-sonnet-5.6"]);
    expect(answer).toMatchObject({ content: "An answer from gpt-4o." });
    const models = asked.flatMap(({ model }) => (model === undefined ? [] : [model]));
    expect(models).toEqual(["claude-sonnet-5.6", "gpt-4o"]);
    expect(startModel("github-copilot", "oauth", env)).toBe("gpt-4o");
    expect(insteadOfDefault("github-copilot", "claude-sonnet-5.6", env)).toBeUndefined();
  });

  it("keeps a model that is in the settings, also gpt-4o", async () => {
    const { loadChatConfig } = await import("../chat/config.js");
    const env = computer();
    const settings = { backend: "github-copilot", model: "gpt-4o" };
    writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), JSON.stringify(settings));
    expect(loadChatConfig(scratch, env)).toMatchObject(settings);
  });
});
