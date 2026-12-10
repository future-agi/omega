/**
 * A scripted OpenAI-compatible Chat Completions server on loopback, for code that points a real HTTP
 * provider (`chatCompletionsModel({ baseUrl })`, a CLI's `--base-url`) at "some endpoint" without a key
 * or the network. It answers plain JSON and `stream: true` (server-sent events) requests.
 */
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One scripted answer to a `POST /chat/completions`. */
export interface FakeOpenAITurn {
  /** The answer text. */
  readonly content?: string;
  /** The tool calls the model makes. */
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments?: unknown }[];
  /** The usage the server reports; `totalTokens` defaults to the sum of the other two. */
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number };
  /** Answer this request with this error status (400 or above) instead of a reply. */
  readonly status?: number;
  /**
   * The error message for `status`.
   *
   * @default "scripted HTTP <status>"
   */
  readonly error?: string;
}

/** A turn function: answers from the parsed request body and the 1-based request number. */
export type FakeOpenAITurnFunction = (body: Record<string, unknown>, n: number) => FakeOpenAITurn | Promise<FakeOpenAITurn>;

/** Options for {@link startFakeOpenAIServer}. */
export interface FakeOpenAIServerOptions {
  /**
   * One entry per `POST /chat/completions`, in order: a turn, or a function of the parsed request body and
   * the request number.
   *
   * @default []
   */
  readonly turns?: readonly (FakeOpenAITurn | FakeOpenAITurnFunction)[];
  /**
   * Answers every request after the scripted `turns` run out, from the parsed body and the 1-based request
   * number. Without it, a request past the last turn gets `500 script exhausted`. For a server that fronts a
   * real model, where the number of requests a turn takes is up to the model.
   */
  readonly fallback?: FakeOpenAITurnFunction;
}

/** One request the fake server received. */
export interface FakeOpenAIRequest {
  /** The HTTP method. */
  readonly method: string;
  /** The request path, such as `/v1/chat/completions`. */
  readonly path: string;
  /** The request headers, as Node parsed them. */
  readonly headers: Readonly<IncomingHttpHeaders>;
  /** The parsed JSON body (`{}` for an empty one). */
  readonly body: any;
}

/** A running fake server. */
export interface FakeOpenAIServer {
  /** `http://127.0.0.1:<port>/v1`, for `chatCompletionsModel({ baseUrl })` or a CLI's `--base-url`. */
  readonly baseUrl: string;
  /** Every request received, `{ method, path, headers, body }`, in order. */
  readonly requests: readonly FakeOpenAIRequest[];
  /** Stop the server and drop open connections. */
  close(): Promise<void>;
}

/**
 * Start a scripted Chat Completions server on `127.0.0.1` (a random port). Each `POST .../chat/completions`
 * takes the next turn; a turn with `status` fails that request. When the script runs out, the server
 * answers 500 with a message that says so, and any other route answers 404.
 */
export async function startFakeOpenAIServer(options: FakeOpenAIServerOptions = {}): Promise<FakeOpenAIServer> {
  const turns = options.turns ?? [];
  const requests: FakeOpenAIRequest[] = [];
  let answered = 0;

  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", async () => {
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        return sendJson(res, 400, { error: { message: "fake OpenAI server: request body is not JSON" } });
      }
      const method = req.method ?? "GET";
      const path = req.url ?? "/";
      requests.push({ method, path, headers: req.headers, body });
      if (method !== "POST" || !path.endsWith("/chat/completions")) {
        return sendJson(res, 404, { error: { message: `fake OpenAI server: no route for ${method} ${path}` } });
      }
      answered += 1;
      const entry = turns[answered - 1] ?? options.fallback;
      if (entry === undefined) {
        return sendJson(res, 500, {
          error: { message: `fake OpenAI server: script exhausted at request ${answered} (${turns.length} scripted)` }
        });
      }
      let turn: FakeOpenAITurn;
      try {
        turn = typeof entry === "function" ? await entry(body, answered) : entry;
      } catch (error) {
        return sendJson(res, 500, { error: { message: `fake OpenAI server: turn ${answered} threw: ${(error as Error).message}` } });
      }
      if (typeof ownField(turn, "status") === "number" && (ownField(turn, "status") as number) >= 400) {
        return sendJson(res, ownField(turn, "status") as number, { error: { message: ownField(turn, "error") ?? `scripted HTTP ${ownField(turn, "status")}` } });
      }
      const toolCalls = (turn.toolCalls ?? []).map((call, index) => ({
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(ownField(call, "arguments") ?? {}) }
      }));
      const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
      const usage = turn.usage
        ? {
            prompt_tokens: turn.usage.inputTokens ?? 0,
            completion_tokens: turn.usage.outputTokens ?? 0,
            total_tokens: turn.usage.totalTokens ?? (turn.usage.inputTokens ?? 0) + (turn.usage.outputTokens ?? 0)
          }
        : undefined;

      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const event = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        if (turn.content) event({ choices: [{ index: 0, delta: { role: "assistant", content: turn.content } }] });
        if (toolCalls.length > 0) event({ choices: [{ index: 0, delta: { tool_calls: toolCalls } }] });
        event({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }], ...(usage ? { usage } : {}) });
        return res.end("data: [DONE]\n\n");
      }
      const message = {
        role: "assistant",
        content: turn.content ?? "",
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map(({ index: _index, ...call }) => call) } : {})
      };
      return sendJson(res, 200, {
        id: `chatcmpl-fake-${answered}`,
        object: "chat.completion",
        model: body.model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        ...(usage ? { usage } : {})
      });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      })
  };
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
import { ownField } from "../own-fields.js";
