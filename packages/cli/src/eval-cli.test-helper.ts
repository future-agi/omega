import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { ownField } from "./own-fields.js";

/** One request the stand-in model received. */
export interface ModelCall {
  readonly path: string;
  readonly model: unknown;
  readonly authorization: string;
  readonly judge: boolean;
}

/** What the stand-in model answers: `status` 401 echoes the key back, as some endpoints do. */
export interface ModelAnswers {
  readonly text?: string;
  readonly verdict?: { readonly score: number; readonly passed: boolean; readonly reason: string };
  /** The model that the answer to a judge says it came from; by default the one asked for. */
  readonly judgeModel?: string;
  readonly toolCall?: string;
  readonly status?: number;
}

/**
 * A scratch project folder that is the working directory, with its own OMEGA_HOME and no model variable set. Call it once
 * in a `describe`; the returned functions run in its tests.
 */
export function useEvalProject() {
  let folder = "";
  let before = "";
  const servers: Server[] = [];
  beforeAll(async () => {
    await import("./cli-main.js");
  }, 120_000); // the slow part, so that a test measures its command
  beforeEach(async () => {
    before = process.cwd();
    folder = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-"));
    process.chdir(folder);
    vi.stubEnv("OMEGA_HOME", path.join(folder, "home"));
    for (const name of [
      "OMEGA_MODEL",
      "OMEGA_MODEL_API_KEY",
      "OMEGA_MODEL_BASE_URL",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
    ])
      vi.stubEnv(name, "");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    process.chdir(before);
    for (const server of servers.splice(0))
      await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(folder, { recursive: true, force: true });
  });
  return {
    /** Writes a JSON file in the project and returns its name. */
    async json(name: string, value: unknown): Promise<string> {
      await writeFile(name, JSON.stringify(value));
      return name;
    },
    /** A model on 127.0.0.1 (chat completions, and responses with text) and the calls it received. */
    async model(
      answers: ModelAnswers = {},
    ): Promise<{ readonly url: string; readonly calls: ModelCall[] }> {
      const calls: ModelCall[] = [];
      const server = createServer(async (request, response) => {
        let raw = "";
        for await (const chunk of request) raw += String(chunk);
        const body = (raw === "" ? {} : JSON.parse(raw)) as {
          readonly model?: unknown;
          readonly stream?: boolean;
        };
        const authorization = String(
          request.headers.authorization ?? request.headers["x-api-key"] ?? "",
        );
        const judge = raw.includes("objective evaluation judge");
        const answeredBy = (judge ? ownField(answers, "judgeModel") : undefined) ?? body.model;
        const target = ownField(request, "url") ?? "";
        const status = ownField(answers, "status");
        const send = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        if (target.endsWith("/models"))
          return send(200, { object: "list", data: [{ id: "small", object: "model" }] });
        if (request.method === "GET") return send(404, {}); // a local server is asked what it has loaded: no model call
        calls.push({ path: target, model: body.model, authorization, judge });
        if (status !== undefined)
          return send(status, { error: { message: `refused the key ${authorization}` } });
        const tool =
          answers.toolCall !== undefined && !judge && !raw.includes("call_1")
            ? answers.toolCall
            : undefined;
        const text =
          judge && answers.verdict !== undefined
            ? JSON.stringify(answers.verdict)
            : (answers.text ?? "Hello.");
        if (target.endsWith("/responses")) {
          const answer = {
            id: "r",
            object: "response",
            created_at: 1,
            model: answeredBy,
            status: "completed",
            output: [
              {
                type: "message",
                id: "m",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text, annotations: [] }],
              },
            ],
            usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
          };
          if (body.stream !== true) return send(200, answer);
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              {
                type: "response.output_text.delta",
                item_id: "m",
                output_index: 0,
                content_index: 0,
                delta: text,
              },
              { type: "response.completed", response: answer },
            ]
              .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              .join(""),
          );
          return;
        }
        const message =
          tool === undefined
            ? { role: "assistant", content: text }
            : {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    index: 0,
                    type: "function",
                    function: { name: tool, arguments: "{}" },
                  },
                ],
              };
        const finish_reason = tool === undefined ? "stop" : "tool_calls";
        const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
        if (body.stream !== true)
          return send(200, {
            id: "c",
            object: "chat.completion",
            model: answeredBy,
            choices: [{ index: 0, message, finish_reason }],
            usage,
          });
        response.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: unknown, reason: string | null) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: answeredBy, choices: [{ index: 0, delta, finish_reason: reason }], ...(reason === null ? {} : { usage }) })}\n\n`;
        response.end(`${chunk(message, null)}${chunk({}, finish_reason)}data: [DONE]\n\n`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      servers.push(server);
      return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, calls };
    },
    omega,
  };
}

/** Runs the CLI in this process; an error `runMain` throws reads as the binary prints it. */
async function omega(
  ...argv: string[]
): Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    const { runMain } = await import("./cli-main.js");
    try {
      await runMain(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: Number(process.exitCode ?? 0) };
  } finally {
    process.exitCode = exitCode;
    out.mockRestore();
    err.mockRestore();
  }
}
