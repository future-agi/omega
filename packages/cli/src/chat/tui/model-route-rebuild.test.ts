import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTuiProviderRebind } from "./provider-rebind.js";

const folders: string[] = [];
const running: Array<{ stop?: () => unknown }> = [];
afterEach(async () => {
  for (const controller of running.splice(0)) await controller.stop?.();
  vi.unstubAllGlobals();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
type Vendor = "openai" | "anthropic" | "openrouter";

function newHome(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-model-route-"));
  folders.push(home);
  return {
    HOME: home,
    OMEGA_HOME: home,
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
  };
}

const saveKey = (env: NodeJS.ProcessEnv, vendor: Vendor, name: string) =>
  new OmegaConnectStore({ env }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(KEY(name)),
  });

const signIn = (env: NodeJS.ProcessEnv, name: string) =>
  new OmegaConnectStore({ env }).setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret(KEY(name)),
    refreshToken: new RedactedSecret(KEY(`${name}-refresh`)),
    expiresAt: Date.now() + 3_600_000,
  });

const events = (list: ReadonlyArray<{ readonly type?: string }>): string =>
  list
    .map(
      (event) => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
    )
    .join("");

function answer(url: string, text: string): string {
  if (url.includes("/messages")) {
    return events([
      {
        type: "message_start",
        message: { id: "m", role: "assistant", content: [], usage: { input_tokens: 1 } },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ] as never);
  }
  if (url.includes("/responses")) {
    const output = [
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ];
    return events([
      { type: "response.output_text.delta", delta: text },
      { type: "response.completed", response: { id: "r", status: "completed", output } },
    ] as never);
  }
  const choices = [{ index: 0, delta: { content: text }, finish_reason: "stop" }];
  return `${events([{ id: "c", model: "m", choices }] as never)}data: [DONE]\n\n`;
}

/** A chat whose requests end at a stub. `ask` gives the host, the model and the key that one message was sent with. */
async function chat(env: NodeJS.ProcessEnv, args: readonly string[]) {
  const sent = new Set<string>();
  const said: string[] = [];
  let turn = 0;
  const reply = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/\/(?:chat\/completions|responses|messages)$/u.test(new URL(url).pathname)) {
      const headers = new Headers(init?.headers);
      const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "");
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      sent.add(`${new URL(url).hostname} ${model} ${key}`);
    }
    return new Response(answer(url, `answer-${turn}.`), {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  vi.stubGlobal("fetch", reply);
  const workspaceRoot = path.join(env.HOME ?? "", "project");
  mkdirSync(workspaceRoot, { recursive: true });
  const controller = createLiveTuiController({
    args: ["--no-society-auto", ...args],
    workspaceRoot,
    io: { env, fetch: reply },
  });
  running.push(controller);
  await controller.start({
    onMessage: (message) => said.push(message.text),
    onStreamDelta: (text) => said.push(text),
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  });
  const ask = async (): Promise<readonly string[]> => {
    turn += 1;
    sent.clear();
    const from = said.length;
    controller.submit(`question ${turn}`);
    await vi.waitFor(
      () => expect(said.slice(from).join("")).toMatch(new RegExp(`answer-${turn}\\.|TUI-`, "u")),
      { timeout: 20_000 },
    );
    return [...sent];
  };
  return { controller, ask };
}

describe("a chat started with --model <provider>/<model>", () => {
  it.each([
    ["openai", "gpt-4o-mini", "api.openai.com"],
    ["anthropic", "claude-sonnet-5", "api.anthropic.com"],
    ["openrouter", "openai/gpt-4o-mini", "openrouter.ai"],
  ] as const)(
    "sends %s the model's own name after each change of the key",
    async (vendor, model, host) => {
      const env = newHome();
      await saveKey(env, vendor, "first");
      const { ask } = await chat(env, ["--model", `${vendor}/${model}`]);
      for (const name of ["first", "second", "third"]) {
        await saveKey(env, vendor, name);
        expect(await ask()).toEqual([`${host} ${model} ${KEY(name)}`]);
      }
    },
    60_000,
  );

  it("does the same with --backend beside it", async () => {
    const env = newHome();
    await saveKey(env, "openai", "first");
    const { ask } = await chat(env, ["--backend", "openai", "--model", "openai/gpt-4o-mini"]);
    expect(await ask()).toEqual([`api.openai.com gpt-4o-mini ${KEY("first")}`]);
    await saveKey(env, "openai", "second");
    expect(await ask()).toEqual([`api.openai.com gpt-4o-mini ${KEY("second")}`]);
  }, 60_000);

  it("stays on the key of the environment when the saved sign-in is renewed or removed", async () => {
    const env = { ...newHome(), OPENAI_API_KEY: KEY("env") };
    await signIn(env, "signed-in");
    const { ask } = await chat(env, ["--model", "openai/gpt-4o-mini"]);
    const same = [`api.openai.com gpt-4o-mini ${KEY("env")}`];
    expect(await ask()).toEqual(same);
    await signIn(env, "renewed");
    expect(await ask()).toEqual(same);
    await signIn(env, "again");
    expect(await ask()).toEqual(same);
    await new OmegaConnectStore({ env }).clearCredential("openai");
    expect(await ask()).toEqual(same);
  }, 60_000);

  it("keeps the model under its own name at a /login in the chat", async () => {
    const env = newHome();
    await saveKey(env, "openai", "first");
    const { controller, ask } = await chat(env, ["--model", "openai/gpt-4o-mini"]);
    let shown = "openai/gpt-4o-mini"; // the model as the screen names it
    for (const name of ["first", "second", "third"]) {
      await controller.loginApiKey?.("openai", KEY(name));
      if (name !== "first") {
        // What the App does after /login for the provider in use: it keeps the model that the screen names.
        await vi.waitFor(async () => {
          const kept = await controller.switchModel?.("openai", shown);
          expect(kept).toEqual(expect.objectContaining({ ok: true, model: "gpt-4o-mini" }));
        });
        shown = "gpt-4o-mini";
      }
      expect(await ask()).toEqual([`api.openai.com gpt-4o-mini ${KEY(name)}`]);
    }
  }, 60_000);

  it("follows /model from then on", async () => {
    const env = newHome();
    await saveKey(env, "openai", "first");
    const { controller, ask } = await chat(env, ["--model", "openai/gpt-4o-mini"]);
    expect(await ask()).toEqual([`api.openai.com gpt-4o-mini ${KEY("first")}`]);
    await vi.waitFor(async () => {
      const switched = await controller.switchModel?.("openai", "gpt-4.1-mini");
      expect(switched).toEqual(expect.objectContaining({ ok: true }));
    });
    await saveKey(env, "openai", "second");
    expect(await ask()).toEqual([`api.openai.com gpt-4.1-mini ${KEY("second")}`]);
  }, 60_000);

  it("asks for the model by its own id where another sign-in takes over", async () => {
    const env = newHome();
    const asked: Array<string | undefined> = [];
    const rebound = await resolveTuiProviderRebind({
      vendor: "openai",
      model: "openai/gpt-4o-mini",
      modelRoute: { named: "openai/gpt-4o-mini", modelId: "gpt-4o-mini" },
      env,
      resolveBackend: async (request) => {
        asked.push(request.model);
        return { ok: false, vendor: "openai", reason: "none here" };
      },
    });
    expect(asked).toEqual(["gpt-4o-mini"]);
    expect(rebound).toEqual({ ok: false, reason: "none here" });
  });
});
