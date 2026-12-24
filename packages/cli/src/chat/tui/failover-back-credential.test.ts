import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";

const folders: string[] = [];
const running: Array<{ stop?: () => unknown }> = [];
afterEach(async () => {
  for (const controller of running.splice(0)) await controller.stop?.();
  vi.unstubAllGlobals();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
type Vendor = "openai" | "anthropic";

function newHome(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-failover-key-"));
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
  throw new Error(`no answer for ${url}`);
}

/** A chat whose requests end at a stub. `ask` gives the host, the model and the key that one message was sent with. */
async function chat(env: NodeJS.ProcessEnv, args: readonly string[]) {
  const sent = new Set<string>();
  const said: string[] = [];
  let turn = 0;
  let down = false;
  const reply = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/\/(?:chat\/completions|responses|messages)$/u.test(new URL(url).pathname)) {
      const headers = new Headers(init?.headers);
      const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "");
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      sent.add(`${new URL(url).hostname} ${model} ${key}`);
      if (down) {
        const error = {
          type: "insufficient_quota",
          code: "insufficient_quota",
          message: "You exceeded your current quota",
        };
        return new Response(JSON.stringify({ error }), { status: 429 });
      }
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
  const ask = async (withProvidersDown = false): Promise<readonly string[]> => {
    turn += 1;
    down = withProvidersDown;
    sent.clear();
    const from = said.length;
    controller.submit(`question ${turn}`);
    await vi.waitFor(
      () => expect(said.slice(from).join("")).toMatch(new RegExp(`answer-${turn}\\.|TUI-`, "u")),
      { timeout: 20_000 },
    );
    return [...sent];
  };
  return { ask };
}

describe("a chat that tried another provider and went back to its own", () => {
  it.each<[changed: Vendor, goesOnWith: string]>([
    ["openai", "the new key of its provider"],
    ["anthropic", "the key it had, when the other provider got a new one"],
  ])(
    "after a new key for %s goes on with %s",
    async (changed) => {
      const env = newHome();
      await saveKey(env, "openai", "openai-first");
      await saveKey(env, "anthropic", "anthropic-first");
      const { ask } = await chat(env, ["--backend", "openai", "--model", "gpt-4o-mini"]);
      const tried = await ask(true);
      expect(tried.map((request) => request.split(" ")[0])).toEqual([
        "api.openai.com",
        "api.anthropic.com",
      ]);
      await saveKey(env, changed, `${changed}-second`);
      const key = changed === "openai" ? "openai-second" : "openai-first";
      expect(await ask()).toEqual([`api.openai.com gpt-4o-mini ${KEY(key)}`]);
    },
    60_000,
  );
});

describe("a chat started with --model <provider>/<model>, when its provider is in trouble", () => {
  const hosts = async (model: string) => {
    const env = newHome();
    await saveKey(env, "openai", "openai-first");
    await saveKey(env, "anthropic", "anthropic-first");
    const { ask } = await chat(env, ["--model", model]);
    return (await ask(true)).map((request) => request.split(" ")[0]);
  };

  it("asks the next provider that has a key", async () => {
    const tried = await hosts("openai/gpt-4o-mini");
    expect(tried.slice(0, 2)).toEqual(["api.openai.com", "api.anthropic.com"]);
  }, 60_000);

  it.each(["ollama/qwen3", "lmstudio/qwen3"])(
    "never goes from the local %s to one of them",
    async (model) => {
      expect(await hosts(model)).toEqual(["localhost"]);
    },
    60_000,
  );
});
