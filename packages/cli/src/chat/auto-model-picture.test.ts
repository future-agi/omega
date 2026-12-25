/** `--model auto` and a picture: the words choose the provider, and the model there is one that the chat sends a picture to. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { selectAutoModelForTurn } from "./auto-model-selector.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";

const [TEXT, SIGHT] = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"];
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("the choice", () => {
  const groq = {
    vendor: "groq",
    configured: true,
    defaultModel: TEXT,
    models: [TEXT, SIGHT, "openai/gpt-oss-20b"],
  };
  const claude = {
    vendor: "anthropic",
    configured: true,
    defaultModel: "claude-opus-5-6",
    models: ["claude-opus-5-6", "claude-haiku-5-5"],
  };
  const readsPictures = (_vendor: string, model: string) => /^(?:qwen|claude)/u.test(model);
  const ask = (more: Partial<Parameters<typeof selectAutoModelForTurn>[0]> = {}) => {
    const { vendor, model } = selectAutoModelForTurn({
      prompt: "what is this?",
      candidates: [groq, claude],
      currentVendor: "groq",
      currentModel: TEXT,
      ...more,
    });
    return `${vendor} ${model}`;
  };

  it("stays with the provider of the words and takes a model there that reads pictures", () => {
    expect(ask()).toBe(`groq ${TEXT}`);
    expect(ask({ readsPictures })).toBe(`groq ${SIGHT}`);
    expect(ask({ readsPictures, hasImages: true, candidates: [groq] })).toBe(`groq ${SIGHT}`); // the full screen
  });

  it("is the same as without a picture where that model reads them", () => {
    for (const prompt of ["what is this?", "prove that this has no race condition"])
      expect(ask({ prompt, currentVendor: "anthropic", readsPictures })).toBe(
        ask({ prompt, currentVendor: "anthropic" }),
      );
  });

  it("does not go to another provider when this one has no such model, or the account or the company refuses it", () => {
    expect(ask({ readsPictures: () => false })).toBe(`groq ${TEXT}`);
    expect(ask({ readsPictures, refused: new Set([`groq:${SIGHT}`]) })).toBe(`groq ${TEXT}`);
    expect(ask({ readsPictures, isAllowed: (_vendor, model) => model !== SIGHT })).toBe(
      `groq ${TEXT}`,
    );
  });

  it("asks no list about a server of the person's own", () => {
    expect(ask({ readsPictures, candidates: [{ ...groq, ownServer: true }] })).toBe(`groq ${TEXT}`);
  });

  it("takes one that costs no more, and else the cheapest", () => {
    const of = (vendor: string, models: string[], prompt: string) =>
      ask({
        prompt,
        candidates: [{ vendor, configured: true, defaultModel: models[0]!, models }],
        currentVendor: vendor,
        readsPictures: (_vendor, model) => model !== models[0],
      });
    expect(
      of(
        "deepseek",
        ["deepseek-v4-pro", "deepseek-v5-vision", "deepseek-flash"],
        "prove that this has no race condition",
      ),
    ).toBe("deepseek deepseek-flash");
    for (const prompt of ["what is this?", "prove that this has no race condition"])
      expect(of("perplexity", ["sonar", "sonar-pro", "sonar-reasoning-pro"], prompt)).toBe(
        "perplexity sonar-reasoning-pro",
      ); // 3/15 and 2/8
  });

  it("leaves a sign-in its own model, whose list is not the one of the keys", () => {
    const kimi = {
      vendor: "moonshot",
      configured: true,
      defaultModel: "kimi-for-coding",
      models: ["kimi-for-coding", "kimi-k3.1-pro"],
    };
    const kimiReads = {
      currentVendor: "moonshot",
      readsPictures: (_vendor: string, model: string) => model === "kimi-k3.1-pro",
    };
    expect(ask({ ...kimiReads, candidates: [{ ...kimi, authMode: "oauth" }] })).toBe(
      "moonshot kimi-for-coding",
    );
    expect(ask({ ...kimiReads, candidates: [{ ...kimi, authMode: "apiKey" }] })).toBe(
      "moonshot kimi-k3.1-pro",
    );
  });

  it("says in its line which model takes no pictures", () => {
    const line = (more: object) =>
      selectAutoModelForTurn({
        prompt: "what is this?",
        candidates: [groq],
        currentVendor: "groq",
        currentModel: TEXT,
        ...more,
      }).reason;
    expect(line({ readsPictures })).toBe(`${line({})}; ${TEXT} takes no pictures`);
    expect(line({ readsPictures: () => false })).toBe(line({}));
  });
});

describe("a chat with --model auto", () => {
  let home = "";
  let sent: string[] = [];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-auto-picture-"));
    writeFileSync(path.join(home, "shot.png"), Buffer.from(PIXEL, "base64"));
    const model = (id: string, input: string[]) => ({
      [id]: {
        id,
        tool_call: true,
        modalities: { input, output: ["text"] },
        limit: { context: 131_072, output: 8_192 },
        cost: { input: 0.3, output: 0.7 },
      },
    });
    const api = {
      groq: {
        id: "groq",
        models: { ...model(TEXT, ["text"]), ...model(SIGHT, ["text", "image"]) },
      },
    };
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({ fetchedAt: Date.now(), api }),
    );
    sent = [];
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { hostname } = new URL(String(input instanceof Request ? input.url : input));
      if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${hostname}`);
      sent.push(
        `${hostname} ${(JSON.parse(init.body) as { model: string }).model}${init.body.includes(PIXEL) ? " with the picture" : ""}`,
      );
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    }) as typeof fetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const io = () => ({
    workspace: home,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      OMEGA_HOME: home,
      GROQ_API_KEY: "test-groq",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_TELEMETRY: "0",
    },
  });
  const line = async (...args: string[]) => {
    await chatCommand(["--no-tui", "--model", "auto", "--trust-directory", "trusted", ...args], {
      ...io(),
      isTty: false,
      sleep: async () => {},
      stdout: { write: () => true } as never,
      stdin: (async function* () {
        yield "what is this?\n";
        yield "/exit\n";
      })() as never,
    });
    return [...new Set(sent)];
  };

  it.each<[string, string[]]>([
    ["the line chat", []],
    ["-p", ["-p", "what is this?"]],
  ])(
    "%s sends --image to a model that reads it",
    async (_name, args) => {
      expect(await line(...args, "--image", "shot.png")).toEqual([
        `api.groq.com ${SIGHT} with the picture`,
      ]);
      sent = [];
      expect(await line(...args)).toEqual([`api.groq.com ${TEXT}`]);
    },
    60_000,
  );

  it("the full screen does so with a picture in the message", async () => {
    const statuses: Partial<TuiStatus>[] = [];
    const controller = createLiveTuiController({
      args: ["--model", "auto", "--no-society-auto", "--trust-directory", "trusted"],
      workspaceRoot: home,
      io: io(),
    });
    const none = () => {};
    const handlers: TuiEventHandlers = {
      onMessage: none,
      onStreamDelta: none,
      onStreamEnd: none,
      onTool: none,
      onThinking: none,
      onApproval: none,
      onModelOptions: none,
      onExit: none,
      onStatus: (status) => statuses.push(status),
    };
    try {
      await controller.start(handlers);
      await vi.waitFor(() => expect(statuses.some((s) => s.sessionReady === true)).toBe(true), {
        timeout: 20_000,
      });
      controller.submit(`what is this? @${path.join(home, "shot.png")}`);
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 20_000 });
      expect([...new Set(sent)]).toEqual([`api.groq.com ${SIGHT} with the picture`]);
    } finally {
      await controller.shutdown?.();
    }
  }, 60_000);
});
