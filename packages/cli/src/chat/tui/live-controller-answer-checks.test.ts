import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/** What the forced request gets instead of `echo 3`: another command, an empty answer after it, or a hook that runs first. */
interface ForcedRequest {
  readonly command?: string;
  readonly emptyAnswer?: boolean;
  readonly first?: () => void;
}

/** Answers at once, reads a page first when `page` is given, and obeys a request that forces a command. */
class AnsweringProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private wasForced = false;
  constructor(
    private readonly answer: string,
    private readonly page?: ToolCall,
    private readonly forced: ForcedRequest = {},
  ) {}

  private response(request: ModelRequest): ModelResponse {
    this.requests.push(request);
    const answered = request.messages.some((message) => message.role === "tool");
    if (request.toolChoice === "required") {
      this.wasForced = true;
      this.forced.first?.();
      return {
        content: "",
        toolCalls: [
          {
            id: `forced-${this.requests.length}`,
            name: "terminal_exec",
            arguments: { command: this.forced.command ?? "echo", args: ["3"] },
          },
        ],
      };
    }
    if (this.wasForced && this.forced.emptyAnswer === true) return { content: "" };
    if (this.page !== undefined && !answered) return { content: "", toolCalls: [this.page] };
    return { content: this.answer };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const PAGE: ToolCall = {
  id: "page",
  name: "web_fetch",
  arguments: { url: "https://example.com/node-20" },
};
const NOT_COMPUTED = "Not computed: no command for this answer ran without an error.";
const GUARD_WORDS =
  /exact-answer|exact answer|local.executor|answer.contract|candidate|source diversity|evidence|withheld|TUI-TURN-001/iu;

describe("live controller answer checks", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-answer-checks-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  async function ask(
    question: string,
    provider: AnsweringProvider,
    options: {
      env?: Record<string, string>;
      config?: Record<string, unknown>;
      refuse?: boolean;
      then?: string;
      starts?: (stop: () => void) => void;
    } = {},
  ) {
    let cards = 0;
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const home = path.join(root, "home");
    await mkdir(home, { recursive: true });

    const workspace = path.join(root, "work");
    await mkdir(path.join(workspace, ".omega"), { recursive: true });
    if (options.config !== undefined)
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({ chat: options.config }),
      );
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace,
        fetch: (async () =>
          new Response("Node.js 20 came out in April 2023.", {
            status: 200,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
        env: { OMEGA_HOME: home, ...options.env },
      },
      args: [
        "--model",
        "fixture",
        ...(options.refuse === true ? [] : ["--dangerously-allow-all-tools"]),
        "--max-retries",
        "0",
        "--no-society-auto",
        "--solo",
      ],
      workspaceRoot: workspace,
    });
    options.starts?.(() => {
      void controller.interrupt();
    });
    let ends = 0;
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStreamDelta: () => {},
      onStreamEnd: () => {
        ends += 1;
      },
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next) => status.push(next),
      onApproval: (request) => {
        cards += 1;
        controller.resolveApproval(request.id, options.refuse === true ? "deny" : "once");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    try {
      await controller.start(handlers);
      controller.submit(question);
      const settled = () =>
        status.filter((item) => item.busy === false && item.settledTurn === true).length;
      if (options.starts === undefined)
        await vi.waitFor(() => expect(settled()).toBe(1), { timeout: 20_000 });
      else
        await vi.waitFor(
          () => expect(messages.some((message) => message.text.includes("interrupted"))).toBe(true),
          { timeout: 20_000 },
        );
      if (options.then !== undefined) {
        const before = provider.requests.length;
        controller.submit(options.then);
        await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
          timeout: 20_000,
        });
        await vi.waitFor(
          () => expect(messages.some((message) => message.id.startsWith("a-final-"))).toBe(true),
          { timeout: 20_000 },
        );
      }
    } finally {
      controller.stop();
      await controller.shutdown?.();
    }
    return {
      answer: messages.find(
        (message) => message.role === "assistant" && message.id.startsWith("a-final-"),
      )?.text,
      system: messages
        .filter((message) => message.role === "system")
        .map((message) => message.text),
      labels: status.flatMap((item) => (item.statusLabel === undefined ? [] : [item.statusLabel])),
      forced: provider.requests.filter((request) => request.toolChoice === "required").length,
      requests: provider.requests.length,
      finals: messages.filter(
        (message) => message.role === "assistant" && message.id.startsWith("a-final-"),
      ).length,
      told: (provider.requests.at(-1)?.messages ?? [])
        .filter((message) => message.role === "assistant")
        .map((message) => String(message.content).trim()),
      ends,
      cards,
    };
  }

  it("answers an ordinary question with one request and no command", async () => {
    for (const question of [
      "how many?",
      "what is the difference between tcp and udp?",
      "how many lines does each file here have?",
    ]) {
      const turn = await ask(question, new AnsweringProvider("Three."));
      expect(turn, question).toMatchObject({ answer: "Three.", requests: 1, forced: 0 });
      expect(
        [...turn.system, ...turn.labels].filter((text) => GUARD_WORDS.test(text)),
        question,
      ).toEqual([]);
    }
  }, 60_000);

  it("does not ask again after an answer read from one web page", async () => {
    const turn = await ask(
      "which year did node 20 come out?",
      new AnsweringProvider("2023.", PAGE),
    );
    expect(turn).toMatchObject({ answer: "2023.", requests: 2 });
  }, 30_000);

  it("asks once for a command when the person wants code and none ran", async () => {
    const turn = await ask(
      "how many primes are below 6? use code",
      new AnsweringProvider("Three."),
    );
    expect(turn).toMatchObject({ answer: "Three.", forced: 1 });
    expect(turn.labels).toContain("checking the answer");
    expect(
      [...turn.system, ...turn.labels].filter(
        (text) => GUARD_WORDS.test(text) || text.startsWith("Not computed"),
      ),
    ).toEqual([]);

    const counted: ToolCall = {
      id: "counted",
      name: "terminal_exec",
      arguments: { command: "echo", args: ["3"] },
    };
    expect(
      await ask(
        "count the primes below 6 with a script. how many?",
        new AnsweringProvider("Three.", counted),
      ),
    ).toMatchObject({ answer: "Three.", forced: 0 });
  }, 60_000);

  it("asks for no command when the number that the person wants is one of the turn's own steps", async () => {
    const keep: ToolCall = {
      id: "keep",
      name: "remember",
      arguments: { fact: "The cat is called Tom." },
    };
    const turn = await ask(
      "Remember that the cat is called Tom and double-check it. Tell me how many facts you kept.",
      new AnsweringProvider("I kept one.", keep),
    );
    expect(turn).toMatchObject({ answer: "I kept one.", forced: 0 });
    expect(turn.system).not.toContain(NOT_COMPUTED);
    // Nor when it did nothing yet and waits for a yes.
    const waits = await ask(
      "Send all 26 and double-check it. Tell me how many you sent.",
      new AnsweringProvider("There are 26 customers. Shall I send the mails now?"),
    );
    expect(waits).toMatchObject({ forced: 0, requests: 1 });
  }, 30_000);

  it("keeps the answer when the person refuses the command, and does not ask for another", async () => {
    const command: ToolCall = {
      id: "refused",
      name: "terminal_exec",
      arguments: { command: "python3", args: ["-c", "print(3)"] },
    };
    const turn = await ask(
      "how many primes are below 6? use code",
      new AnsweringProvider("Three.", command),
      { refuse: true },
    );
    expect(turn).toMatchObject({ answer: "Three.", forced: 0, cards: 1 });
    expect(turn.system).toContain(NOT_COMPUTED);
    expect(turn.system.filter((text) => GUARD_WORDS.test(text))).toEqual([]);
  }, 30_000);

  it("says that nothing was computed when the command ends with an error, and does not ask for another", async () => {
    const checked = await ask(
      "how many primes are below 6? use code",
      new AnsweringProvider("Three.", undefined, { command: "false" }),
    );
    expect(checked).toMatchObject({ answer: "Three.", forced: 1 });
    expect(checked.system.filter((text) => text === NOT_COMPUTED)).toHaveLength(1);

    const own: ToolCall = {
      id: "failed",
      name: "terminal_exec",
      arguments: { command: "false", args: [] },
    };
    const tried = await ask(
      "how many primes are below 6? use code",
      new AnsweringProvider("Three.", own),
    );
    expect(tried).toMatchObject({ answer: "Three.", forced: 0, requests: 2 });
    expect(tried.system.filter((text) => text === NOT_COMPUTED)).toHaveLength(1);
  }, 60_000);

  it("keeps the first answer without that line when the command ended well and the second answer is empty", async () => {
    const turn = await ask(
      "how many primes are below 6? use code",
      new AnsweringProvider("Three.", undefined, { emptyAnswer: true }),
    );
    expect(turn).toMatchObject({ answer: "Three.", forced: 1 });
    expect(turn.system).not.toContain(NOT_COMPUTED);
  }, 30_000);

  it("leaves the answer once, on the screen and in the history, when the person stops the check", async () => {
    let stop = (): void => {};
    const provider = new AnsweringProvider("Three.", undefined, {
      first: () => {
        stop();
      },
    });
    const turn = await ask("how many primes are below 6? use code", provider, {
      starts: (interrupt) => {
        stop = interrupt;
      },
      then: "thanks",
    });
    expect(turn.system).not.toContain(NOT_COMPUTED);
    // The one final answer is that of "thanks"; the stopped turn's answer stands on the screen as it was streamed.
    expect(turn).toMatchObject({ forced: 1, finals: 1, told: ["Three."] });
  }, 30_000);

  it("checks every answer under the project's setting and under the environment variable", async () => {
    expect(
      (await ask("how many?", new AnsweringProvider("Three."), { config: { answerChecks: true } }))
        .forced,
    ).toBe(1);
    const measured = await ask("how many?", new AnsweringProvider("Three."), {
      env: { OMEGA_CHAT_ANSWER_CHECKS: "on" },
    });
    expect(measured.forced).toBe(1);
    expect(measured.labels).toContain("computing the exact answer locally");
  }, 60_000);
});
