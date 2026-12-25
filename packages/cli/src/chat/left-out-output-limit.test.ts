import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLeftOutOutputLimitNote, openAiRouteOutputLimit } from "./left-out-output-limit.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

const LINE = /is not used: the model service of this chat takes no output limit\./gu;
const RAISED = /is sent as 2048, the smallest limit a run with one message uses\./gu;
const NOT_USED = /is not used in a chat that keeps reading messages\./gu;
const SKEPTIC =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

async function* lines(...values: readonly string[]): AsyncIterable<string> {
  yield* values;
}

/** Answers every turn and, like a ChatGPT sign-in, refuses a request that carries an output limit. */
function service(honorsMaxOutputTokens: boolean): ModelProvider & { readonly limits: unknown[] } {
  const limits: unknown[] = [];
  const answer = (request: ModelRequest): string => {
    if (request.agent.id !== "omega-chat") return SKEPTIC;
    limits.push(request.maxOutputTokens);
    if (!honorsMaxOutputTokens && request.maxOutputTokens !== undefined)
      throw new Error("capped request refused");
    return "Hello there.";
  };
  return {
    id: "fixture",
    supports: ["text"],
    honorsMaxOutputTokens,
    limits,
    async generate(request) {
      return { content: answer(request) };
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const content = answer(request);
      yield { kind: "model.stream.delta", content };
      yield { kind: "model.stream.completed", response: { content } };
    },
  };
}

describe("an output limit on a service that takes none", () => {
  let root: string;
  let stderr: string;
  const controllers: ChatTuiController[] = [];
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-left-out-limit-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("OMEGA_HOME", path.join(root, ".omega"));
    stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
  });
  afterEach(async () => {
    for (const controller of controllers.splice(0))
      await (controller.shutdown?.() ?? controller.stop());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function chat(
    args: readonly string[],
    options: {
      provider?: ModelProvider;
      route?: readonly string[];
      env?: Record<string, string>;
      stdin?: AsyncIterable<string>;
    },
  ): Promise<{ code: number; stdout: string }> {
    let stdout = "";
    const code = await chatCommand(
      [...(options.route ?? ["--backend", "openai", "--model", "fixture"]), ...args],
      {
        stdout: { write: (value: string) => ((stdout += value), true) },
        isTty: false,
        color: false,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root,
          OMEGA_HOME: path.join(root, ".omega"),
          OMEGA_NO_UPDATE_CHECK: "1",
          ...options.env,
        },
        workspace: root,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      },
    );
    return { code, stdout };
  }

  it.each([
    ["the variable", [], { OMEGA_MAX_OUTPUT_TOKENS: "9000" }, "OMEGA_MAX_OUTPUT_TOKENS=9000 "],
    ["the flag", ["--max-output-tokens", "9000"], {}, "--max-output-tokens 9000 "],
    [
      "both",
      ["--max-output-tokens", "9000"],
      { OMEGA_MAX_OUTPUT_TOKENS: "8000" },
      "--max-output-tokens 9000 ",
    ],
  ])(
    "answers `omega chat <prompt>` and names %s once on stderr",
    async (_name, args, env, named) => {
      const provider = service(false);
      const result = await chat([...args, "hello"], { provider, env });
      expect(result.code, result.stdout).toBe(0);
      expect(result.stdout).toContain("Hello there.");
      expect(result.stdout).not.toMatch(LINE);
      expect(provider.limits.every((limit) => limit === undefined)).toBe(true);
      expect(stderr.match(LINE)).toHaveLength(1);
      expect(stderr).toContain(named);
    },
    60_000,
  );

  it("keeps --json output clean", async () => {
    const result = await chat(["--json", "hello"], {
      provider: service(false),
      env: { OMEGA_MAX_OUTPUT_TOKENS: "9000" },
    });
    expect(result.code, result.stdout).toBe(0);
    for (const line of result.stdout.trim().split("\n"))
      expect(() => JSON.parse(line)).not.toThrow();
    expect(stderr.match(LINE)).toHaveLength(1);
  }, 60_000);

  it("says it once in a chat with two piped messages", async () => {
    const result = await chat([], {
      provider: service(false),
      env: { OMEGA_MAX_OUTPUT_TOKENS: "9000" },
      stdin: lines("one", "two"),
    });
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout.match(/Hello there\./gu)?.length).toBeGreaterThanOrEqual(2);
    expect(stderr.match(LINE)).toHaveLength(1);
  }, 60_000);

  it("still sends the limit to a service that takes one, and says nothing", async () => {
    const provider = service(true);
    const result = await chat(["hello"], { provider, env: { OMEGA_MAX_OUTPUT_TOKENS: "9000" } });
    expect(result.code, result.stdout).toBe(0);
    expect(provider.limits[0]).toBe(9000);
    expect(stderr).not.toMatch(LINE);
  }, 60_000);

  it.each([
    ["the flag", ["--max-output-tokens", "900"], {}, "--max-output-tokens 900 "],
    ["the variable", [], { OMEGA_MAX_OUTPUT_TOKENS: "900" }, "OMEGA_MAX_OUTPUT_TOKENS=900 "],
  ])(
    "says that a small limit from %s is raised in a run with one message",
    async (_name, args, env, named) => {
      const provider = service(true);
      const result = await chat([...args, "--json", "hello"], { provider, env });
      expect(result.code, result.stdout).toBe(0);
      expect(provider.limits[0]).toBe(2048);
      expect(stderr.match(RAISED)).toHaveLength(1);
      expect(stderr).toContain(named);
      for (const line of result.stdout.trim().split("\n"))
        expect(() => JSON.parse(line)).not.toThrow();
    },
    60_000,
  );

  it("says once that a chat with piped messages does not use the limit", async () => {
    const provider = service(true);
    const result = await chat(["--max-output-tokens", "9000"], {
      provider,
      stdin: lines("one", "two"),
    });
    expect(result.code, result.stdout).toBe(0);
    expect(provider.limits).toEqual([undefined, undefined]);
    expect(stderr.match(NOT_USED)).toHaveLength(1);
    expect(stderr).toContain("--max-output-tokens 9000 ");
    expect(result.stdout).not.toMatch(NOT_USED);
  }, 60_000);

  it("says nothing through the gateway, except for the flag in the full screen", () => {
    const gateway: ModelProvider = {
      ...service(true),
      route: { providerId: "gateway", endpointId: "chat-completions", modelId: "fixture" },
    };
    const note = createLeftOutOutputLimitNote(
      ["--max-output-tokens", "900"],
      {},
      { oneShot: false },
    );
    expect(note(gateway)).toBeUndefined();
    expect(note(service(true))).toMatch(NOT_USED);

    const fullScreen = { oneShot: false, fullScreen: true };
    expect(
      createLeftOutOutputLimitNote(["--max-output-tokens", "900"], {}, fullScreen)(gateway),
    ).toBe(
      "--max-output-tokens 900 is not used in the full screen. Through the gateway, OMEGA_MAX_OUTPUT_TOKENS sets the limit there.",
    );
    expect(
      createLeftOutOutputLimitNote([], { OMEGA_MAX_OUTPUT_TOKENS: "900" }, fullScreen)(gateway),
    ).toBeUndefined();
  });

  it("says nothing without a limit", async () => {
    const result = await chat(["hello"], { provider: service(false) });
    expect(result.code, result.stdout).toBe(0);
    expect(stderr).not.toMatch(LINE);
    expect(
      createLeftOutOutputLimitNote(
        [],
        { OMEGA_MAX_OUTPUT_TOKENS: "off" },
        { oneShot: false },
      )(service(false)),
    ).toBeUndefined();
  }, 60_000);

  it.each([
    ["takes none", false, LINE],
    ["takes one", true, NOT_USED],
  ])(
    "shows it once in the full screen, as a message, when the service %s",
    async (_name, takes, line) => {
      vi.stubEnv("OMEGA_MAX_OUTPUT_TOKENS", "9000");
      const messages: TuiMessage[] = [];
      let settled = 0;
      const noop = (): void => {};
      const handlers: TuiEventHandlers = {
        onMessage: (message) => messages.push(message),
        onStatus: (status) => {
          if (status.settledTurn === true) settled++;
        },
        onStreamDelta: noop,
        onStreamEnd: noop,
        onTool: noop,
        onThinking: noop,
        onApproval: noop,
        onModelOptions: noop,
        onSocietyTree: noop,
        onExit: noop,
      };
      const controller = createLiveTuiController({
        io: {
          provider: service(takes),
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          workspace: root,
        },
        args: ["--model", "fixture"],
        workspaceRoot: root,
      });
      controllers.push(controller);
      await controller.start(handlers);
      for (const [turn, text] of ["hello there friend", "and once more please"].entries()) {
        controller.submit(text);
        await vi.waitFor(() => expect(settled).toBeGreaterThan(turn), { timeout: 20_000 });
      }
      expect(
        messages.filter(
          (message) => message.role === "system" && message.text.match(line) !== null,
        ),
      ).toHaveLength(1);
      expect(stderr).not.toMatch(line);
    },
    60_000,
  );

  it.each([
    ["none chosen, gpt-5.5", "gpt-5.5", [], {}, 65_536, undefined],
    ["none chosen, gpt-4o-mini", "gpt-4o-mini", [], {}, 65_536, undefined],
    ["the flag", "gpt-4o-mini", ["--max-output-tokens", "4000"], {}, 4000, 4000],
    ["the variable", "gpt-4o-mini", [], { OMEGA_MAX_OUTPUT_TOKENS: "4000" }, 4000, 4000],
    ["turned off", "gpt-5.5", [], { OMEGA_MAX_OUTPUT_TOKENS: "off" }, undefined, undefined],
  ])(
    "gives a one-shot run on the OpenAI API its output limit: %s",
    async (_name, model, args, env, backendLimit, slashLimit) => {
      const sent: Record<string, unknown>[] = [];
      vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push(body);
        const output = [
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Hello there.", annotations: [] }],
          },
        ];
        const response = { id: "resp_1", model: body.model, status: "completed", output };
        if (body.stream !== true) return Response.json(response);
        const events = [
          {
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "Hello there.",
          },
          { type: "response.completed", response },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      });
      for (const { route, limit } of [
        { route: ["--backend", "openai", "--model", model], limit: backendLimit },
        ...["openai", "OpenAI", "gpt", "Gpt", "codex"].map((name) => ({
          route: ["--model", `${name}/${model}`],
          limit: slashLimit,
        })),
      ]) {
        sent.length = 0;
        const result = await chat([...args, "hello"], {
          route,
          env: { ...env, OPENAI_API_KEY: "sk-test-not-real" },
        });
        expect(result.code, result.stdout).toBe(0);
        expect(result.stdout).toContain("Hello there.");
        expect(sent.length).toBeGreaterThan(0);
        expect(sent[0]?.max_output_tokens, route.join(" ")).toBe(limit);
        expect(stderr).not.toMatch(LINE);
      }
    },
    60_000,
  );

  it("leaves the built-in limit out only for a model named with OpenAI before the slash", () => {
    const route = { endpointId: "api", modelId: "gpt-5.5" };
    const openai = { route: { ...route, providerId: "openai" } };
    for (const name of ["openai", "OpenAI", "gpt", "Gpt", "codex"])
      expect(openAiRouteOutputLimit(`${name}/gpt-5.5`, {}, openai), name).toEqual({
        disableOutputTokenCap: true,
      });
    for (const name of ["gpt-5.5", "gpt", "groq/gpt-5.5", "ft:gpt-4o/mine"])
      expect(openAiRouteOutputLimit(name, {}, openai), name).toEqual({});
    expect(
      openAiRouteOutputLimit("openai/gpt-5.5", {}, { route: { ...route, providerId: "gateway" } }),
    ).toEqual({});
    expect(openAiRouteOutputLimit("openai/gpt-5.5", {}, {})).toEqual({});
  });
});
