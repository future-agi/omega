import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  modelProviderDeclaration,
  type ModelProvider,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CONNECT_VENDORS, resolveConnectBackend } from "../connect/backend.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import { createGatewayChatProvider } from "./gateway-billed-cost.js";
import { createModelCallMeter } from "./model-call-meter.js";
import { defaultModelIn190 } from "./old-default-models.js";
import {
  resolveAutoModelBackend,
  resolveDefaultConnectBackend,
  resolveGatewayDefault,
  wrapEachDefault,
} from "./previous-default-model.js";
import { createLiveTuiController } from "./tui/live-controller.js";

/**
 * A provider takes the part of a request that did not change from its cache, up to the first difference. While the model works
 * with tools, each request holds the one before it, so its beginning may not change: else the conversation is billed anew at
 * every step. No request leaves the test.
 */

type Json = Record<string, unknown>;
const STEPS = 3;
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const messagesOf = (body: Json): Json[] => list(body["messages"] ?? body["input"]);
/** What a provider compares: the marks for its cache move along with the conversation. */
const plain = (value: unknown): string =>
  JSON.stringify(value, (key, each: unknown) => (key === "cache_control" ? undefined : each));
const isTop = ({ role }: Json): boolean => role === "system" || role === "developer";

/** The beginning of a request: the tools, and every text for the model that stands before the conversation. */
function startOf(body: Json): string {
  const messages = messagesOf(body);
  const first = messages.findIndex((each) => !isTop(each));
  return plain([body["tools"], body["system"], body["instructions"], messages.slice(0, first)]);
}

const isToolResult = (message: Json): boolean =>
  message["role"] === "tool" ||
  message["type"] === "function_call_output" ||
  list(message["content"]).some(({ type }) => type === "tool_result");

const events = (sent: readonly Json[]): Response =>
  new Response(
    sent
      .map((each) => `event: ${String(each["type"])}\ndata: ${JSON.stringify(each)}\n\n`)
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** One call of the shell tool, or the end of the answer, in the words of the API that was asked. */
function answer(url: string, body: Json, step: number): Response {
  const isLast = step > STEPS;
  const model = String(body["model"]);
  const input = { command: `echo step ${step}` };
  const args = JSON.stringify(input);
  if (/\/messages$/u.test(url)) {
    const block = isLast
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `toolu_${step}`, name: "shell", input: {} };
    const delta = isLast
      ? { type: "text_delta", text: "Done." }
      : { type: "input_json_delta", partial_json: args };
    const message = { id: "m", type: "message", role: "assistant", model, content: [] };
    return events([
      { type: "message_start", message: { ...message, usage: { input_tokens: 5 } } },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: isLast ? "end_turn" : "tool_use" },
        usage: { output_tokens: 3 },
      },
      { type: "message_stop" },
    ]);
  }
  if (/\/responses$/u.test(url)) {
    const item = isLast
      ? {
          type: "message",
          id: "m",
          role: "assistant",
          content: [{ type: "output_text", text: "Done.", annotations: [] }],
        }
      : {
          type: "function_call",
          id: `fc_${step}`,
          call_id: `call_${step}`,
          name: "shell",
          arguments: args,
          status: "completed",
        };
    const response = {
      id: "r",
      model,
      status: "completed",
      output: [item],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    };
    return events([
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]);
  }
  const call = {
    id: `call_${step}`,
    type: "function",
    function: { name: "shell", arguments: args },
  };
  const message = isLast
    ? { role: "assistant", content: "Done." }
    : { role: "assistant", content: null, tool_calls: [{ index: 0, ...call }] };
  const chunk = (delta: Json, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const finish = isLast ? "stop" : "tool_calls";
  if (body["stream"] !== true)
    return Response.json({
      id: "c",
      model,
      choices: [{ index: 0, message, finish_reason: finish }],
    });
  return new Response(`${chunk(message, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-request-start-"));
  mkdirSync(path.join(home, "work"));
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

type AuthMode = "apiKey" | "oauth";
const environment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: home,
  OMEGA_HOME: path.join(home, ".omega"),
  OMEGA_TELEMETRY: "0",
  OMEGA_MODELS_DEV_REFRESH: "0",
  OMEGA_NO_UPDATE_CHECK: "1",
});
const save = async (vendor: ConnectVendor, authMode: AuthMode): Promise<void> => {
  const env = environment();
  await new OmegaConnectStore({ dir: path.join(home, ".omega"), env }).setCredential({
    vendor,
    authMode,
    secret: new RedactedSecret("stand-in", "test"),
    source: "login",
    ...(authMode === "oauth" ? { meta: { chatgptAccountId: "acct_test" } } : {}),
  });
};

/** The requests for the model, in the order they are sent. */
function listen(): readonly Json[] {
  const sent: Json[] = [];
  vi.stubGlobal("fetch", (async (address: RequestInfo | URL, init?: RequestInit) => {
    const url = String(address instanceof Request ? address.url : address);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : {};
    if (messagesOf(body).length === 0) return Response.json({ data: [] });
    sent.push(body);
    return answer(url, body, messagesOf(body).filter(isToolResult).length + 1);
  }) as typeof fetch);
  return sent;
}

const QUESTION = "please run the three commands one after the other and tell me what they print";
const START = ["--trust-directory", "trusted", "--dangerously-allow-all-tools"];
const io = () => ({
  env: environment(),
  workspace: path.join(home, "work"),
  memory: new InMemoryMemoryStore(),
  sessionStore: new InMemoryDurableRunStore(),
});

async function lineChat(args: readonly string[]): Promise<readonly Json[]> {
  const sent = listen();
  await chatCommand(["--no-tui", ...START, ...args], {
    ...io(),
    isTty: false,
    stdinIsTty: false,
    sleep: async () => {},
    stdout: { write: () => true } as never,
    stdin: (async function* () {
      yield `${QUESTION}\n`;
      yield "/exit\n";
    })() as never,
  });
  return sent;
}

async function fullScreen(args: readonly string[]): Promise<readonly Json[]> {
  const sent = listen();
  const controller = createLiveTuiController({
    args: [...START, ...args],
    workspaceRoot: path.join(home, "work"),
    io: io(),
  });
  const silent = () => {};
  await controller.start({
    onMessage: silent,
    onStreamDelta: silent,
    onStreamEnd: silent,
    onTool: silent,
    onThinking: silent,
    onStatus: silent,
    onApproval: silent,
    onModelOptions: silent,
    onExit: silent,
  });
  controller.submit(QUESTION);
  await vi.waitFor(() => expect(sent.length).toBeGreaterThan(STEPS), { timeout: 40_000 });
  await controller.shutdown?.();
  return sent;
}

/** What changed in the beginning, or in the part of the conversation that was there before. */
function changes(sent: readonly Json[]): readonly string[] {
  const steps = sent.slice(0, STEPS + 1);
  if (steps.length <= STEPS) return [`only ${steps.length} requests`];
  return steps.slice(1).flatMap((body, index) => {
    const before = steps[index]!;
    const kept = messagesOf(before).map(isToolResult).lastIndexOf(true) + 1;
    const [was, is] = [before, body].map((each) => plain(messagesOf(each).slice(0, kept)));
    return [
      ...(startOf(before) === startOf(body) ? [] : [`step ${index + 2}: the beginning`]),
      ...(was === is ? [] : [`step ${index + 2}: the conversation`]),
    ];
  });
}

describe("the beginning of a request while the model works with tools", { timeout: 90_000 }, () => {
  /** One of each API that a chat asks, and Claude and OpenAI also with a sign-in. */
  const providers = [
    ["anthropic", "apiKey"],
    ["anthropic", "oauth"],
    ["openai", "apiKey"],
    ["openai", "oauth"],
    ["openrouter", "apiKey"],
    ["google", "apiKey"],
  ] as const;

  it.each(providers)("stays the same in a line chat: %s, %s", async (vendor, authMode) => {
    await save(vendor, authMode);
    for (const way of [[], ["--model", "auto"]])
      expect(
        changes(await lineChat(["--backend", vendor, ...way])),
        way.join(" ") || "no model",
      ).toEqual([]);
  });

  it.each([[[]], [["--model", "auto"]]])(
    "stays the same in the full screen: anthropic %j",
    async (way) => {
      await save("anthropic", "apiKey");
      expect(changes(await fullScreen(["--backend", "anthropic", ...way]))).toEqual([]);
    },
  );
});

describe("a default model", () => {
  /** What the core reads from a provider before it builds a request, inside the wrappers of a chat. */
  const said = (vendor: string, provider: ModelProvider): Record<string, string> => {
    const meter = createModelCallMeter({
      getContext: () => ({ providerId: vendor, model: provider.id }),
    });
    const inChat = wrapEachDefault(provider, (each) => meter.wrapProvider(each));
    const { limits: _own, ...rest } = modelProviderDeclaration(inChat); // a default has limits of its own
    return Object.fromEntries(
      Reflect.ownKeys(rest).map((key) => {
        const value: unknown = Reflect.get(rest, key);
        return [String(key), typeof value === "function" ? "a function" : plain(value)];
      }),
    );
  };

  it("says of itself what the same model says by name, at every provider", async () => {
    // What some providers need beside a key.
    const env = {
      ...environment(),
      AZURE_OPENAI_RESOURCE: "stand-in",
      CLOUDFLARE_ACCOUNT_ID: "stand-in",
      CLOUDFLARE_GATEWAY_ID: "stand-in",
      GOOGLE_CLOUD_PROJECT: "stand-in",
      SNOWFLAKE_ACCOUNT: "stand-in",
    };
    const silent = () => undefined;
    const checked: string[] = [];
    for (const vendor of CONNECT_VENDORS)
      for (const authMode of ["apiKey", "oauth"] as const) {
        await save(vendor, authMode);
        const unnamed = await resolveDefaultConnectBackend({ vendor, env }, silent);
        if (!unnamed.ok) continue; // it needs more than that, or takes no key or no sign-in
        const { model } = unnamed;
        const named = await resolveConnectBackend({ vendor, env, model, exactModel: true });
        if (!named.ok) throw new Error(named.reason);
        const byName = said(vendor, named.provider);
        // The model before this default is asked another way, one that keeps no hints, so the two together keep none.
        if (vendor === "apertis") delete byName["keepsTurnHints"];
        const before = defaultModelIn190(vendor);
        const auto =
          before === undefined
            ? unnamed
            : await resolveAutoModelBackend(
                { vendor, env, model },
                { before, notice: silent, refused: silent },
              );
        if (!auto.ok) throw new Error(auto.reason);
        for (const [way, { provider }] of Object.entries({ unnamed, auto }))
          expect(said(vendor, provider), `${vendor} ${authMode}, ${way}`).toEqual(byName);
        checked.push(vendor);
      }
    expect(new Set(checked).size).toBeGreaterThan(30);
  }, 60_000);

  it("does so at the gateway", () => {
    const env = {
      ...environment(),
      OMEGA_MODEL_BASE_URL: "https://gateway.futureagi.com/v1",
      AGENTCC_API_KEY: "stand-in",
    };
    const build = (model: string) => createGatewayChatProvider(env, model);
    const { model, provider } = resolveGatewayDefault(env, () => undefined, build);
    const byName = said("gateway", build(model));
    expect(byName["keepsTurnHints"]).toBe("true");
    expect(said("gateway", provider)).toEqual(byName);
  });
});
