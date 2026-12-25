/**
 * The full-screen chat says when a key from the environment is used instead of the saved account: once when it
 * starts, and in `/status` for the route it is on now, also after `/model` and after a failover that is taken back.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const OPENAI_NOTE =
  "using OPENAI_API_KEY from the environment; your saved default account is not used";
const SAVED_SIGN_IN = {
  vendor: "anthropic",
  authMode: "oauth",
  secret: "saved-sign-in",
  source: "login",
  refreshToken: "refresh",
  expiresAt: 4_102_444_800_000,
};
const savedKey = (vendor: string) => ({
  authMode: "apiKey",
  secret: `saved-${vendor}-key`,
  source: "manual",
});
let home: string;
let live: ChatTuiController | undefined;
/** `vendor credential` of every model request, in order. */
let sent: string[];
let down: boolean;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-tui-credential-"));
  vi.stubEnv("OMEGA_HOME", home);
  sent = [];
  down = false;
});

afterEach(async () => {
  await (live?.shutdown?.() ?? Promise.resolve(live?.stop()));
  live = undefined;
  resetModelRegistryCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const sse = (events: readonly Record<string, unknown>[]): Response =>
  new Response(
    events
      .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );

const answer = (async (input: string | URL | Request, init?: RequestInit) => {
  if (init?.method !== "POST") return Response.json({ data: [] });
  const claude = (input instanceof Request ? input.url : String(input)).includes("/messages");
  const headers = new Headers(init.headers);
  sent.push(
    `${claude ? "anthropic" : "openai"} ${headers.get("authorization") ?? headers.get("x-api-key")}`,
  );
  if (down) {
    return Response.json(
      {
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded: service temporarily unavailable" },
      },
      { status: claude ? 529 : 503 },
    );
  }
  if (claude) {
    return sse([
      {
        type: "message_start",
        message: {
          id: "m",
          role: "assistant",
          content: [],
          usage: { input_tokens: 4, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stub-ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]);
  }
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return new Response(
    `${chunk({ role: "assistant", content: "stub-ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}) as typeof fetch;

async function startChat(
  args: readonly string[],
  credentials: Record<string, unknown>,
  keys: Record<string, string> = { OPENAI_API_KEY: "environment-key" },
) {
  writeFileSync(
    path.join(home, "connect.json"),
    JSON.stringify({ version: 1, tosAcknowledged: true, credentials }),
    {
      mode: 0o600,
    },
  );
  const workspaceRoot = path.join(home, "ws");
  mkdirSync(workspaceRoot);
  vi.stubGlobal("fetch", answer);
  const controller = createLiveTuiController({
    args: [...args, "--no-society-auto"],
    workspaceRoot,
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      env: { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0", ...keys },
      fetch: answer,
    },
  });
  live = controller;
  const messages: string[] = [];
  const statuses: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status),
    onApproval: (request) => controller.resolveApproval(request.id, "once"),
    onModelOptions: () => {},
    onExit: () => {},
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  return {
    controller,
    messages,
    statuses,
    /** The output of a slash command, up to the line that ends it. */
    async slash(command: string, last: RegExp): Promise<string> {
      const from = messages.length;
      controller.dispatchSlash!(command);
      const text = () => messages.slice(from).join("\n");
      await vi.waitFor(() => expect(text()).toMatch(last), { timeout: 30_000 });
      return text();
    },
    async send(text: string): Promise<void> {
      const from = statuses.length;
      controller.submit(text);
      await vi.waitFor(
        () => expect(statuses.slice(from).some((status) => status.settledTurn === true)).toBe(true),
        { timeout: 60_000 },
      );
    },
  };
}

const status = (chat: Awaited<ReturnType<typeof startChat>>) => chat.slash("/status", /sandbox:/u);

describe("the full-screen chat names a key that replaces the saved account", () => {
  for (const args of [
    ["--backend", "openai"],
    ["--model", "openai/gpt-4o"],
    ["--model", "auto"],
  ]) {
    it(`${args.join(" ")}: once at the start and in /status`, async () => {
      const chat = await startChat(args, { openai: savedKey("openai") });
      expect(chat.messages.filter((text) => text === OPENAI_NOTE)).toHaveLength(1);
      expect(await status(chat)).toContain(`auth source: ${OPENAI_NOTE}`);
      expect(chat.messages.join("\n")).not.toMatch(/environment-key|saved-openai-key/u);
    }, 60_000);
  }

  it("follows /model to another vendor and back", async () => {
    const chat = await startChat(["--backend", "openai"], {
      openai: savedKey("openai"),
      anthropic: savedKey("anthropic"),
    });
    expect(await chat.controller.switchModel!("anthropic", "claude-opus-5-5")).toMatchObject({
      ok: true,
    });
    expect(await status(chat)).not.toContain("auth source:");
    expect(await chat.controller.switchModel!("openai", "gpt-4o")).toMatchObject({ ok: true });
    expect(await status(chat)).toContain(`auth source: ${OPENAI_NOTE}`);
  }, 60_000);

  it("names the first route again after a failover that is taken back", async () => {
    const chat = await startChat(
      ["--backend", "anthropic", "--allow-metered-failover", "--max-retries", "2"],
      { anthropic: SAVED_SIGN_IN, openai: savedKey("openai") },
      { ANTHROPIC_API_KEY: "environment-claude-key", OPENAI_API_KEY: "environment-key" },
    );
    expect(await status(chat)).not.toContain("auth source:");
    down = true;
    await chat.send("first question");
    expect(chat.messages.join("\n")).toMatch(/failover to OpenAI did not complete/u);
    down = false;
    sent = [];
    await chat.send("second question");
    expect(new Set(sent)).toEqual(new Set(["anthropic Bearer saved-sign-in"]));
    expect(await status(chat)).not.toContain("auth source:");
  }, 120_000);
});

describe("the context window does not depend on how the chat starts", () => {
  const window = (id: string, contextWindow: number) => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        version: 1,
        // Another provider has a model of the same name with a window of its own.
        models: [
          { id, provider: "poe", contextWindow: 999_000 },
          { id, provider: "openai", contextWindow },
        ],
      }),
    );
    resetModelRegistryCache();
  };

  for (const args of [
    ["--backend", "openai", "--model", "gpt-4o"],
    ["--model", "openai/gpt-4o"],
  ]) {
    it(`${args.join(" ")}: the meter and /context use the window from models.json`, async () => {
      window("gpt-4o", 50_000);
      const chat = await startChat(args, {});
      expect(chat.statuses.find((frame) => frame.contextMax !== undefined)?.contextMax).toBe(
        50_000,
      );
      expect(await chat.slash("/context", /tools {12}:/u)).toMatch(
        /context window {2}: 50000 tokens \(models\.json\)/u,
      );
    }, 60_000);
  }

  it("shows the window of the new model in the frame that announces a switch", async () => {
    window("gpt-4.1-mini", 60_000);
    const chat = await startChat(["--backend", "openai", "--model", "gpt-4o"], {});
    const from = chat.statuses.length;
    await chat.controller.switchModel!("openai", "gpt-4.1-mini");
    expect(
      chat.statuses.slice(from).find((frame) => frame.contextMax !== undefined)?.contextMax,
    ).toBe(60_000);
  }, 60_000);
});
