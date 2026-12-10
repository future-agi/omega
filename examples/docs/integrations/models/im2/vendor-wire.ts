// Shared by the Groq, OpenRouter, xAI, DeepSeek, Mistral and Azure OpenAI pages: the weather agent's recorded
// replies in the Chat Completions wire format, and a recorder that keeps each request's headers
// exactly as the provider sent them (the replay's own record redacts the key header).
import {
  installReplayFetch,
  type RecordedRequest,
  type ReplayExchange,
  markTestFetch
} from "@omega/core/testing";
import { replyExchange } from "../../../_shared/wire-builders.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

/** The two replies of one run: a get_weather call, then the answer built from its result. */
export function weatherExchanges(model: string): ReplayExchange[] {
  const call = { id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } };
  return [
    replyExchange(model, { id: "01", toolCalls: [call] }, { tools: ["get_weather"] }),
    replyExchange(model, { id: "02", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
}

export interface WireRequest {
  readonly method: string;
  readonly url: string;
  /** Every header, lower-cased, with the real key value. */
  readonly headers: Readonly<Record<string, string>>;
  readonly recorded: RecordedRequest;
}

/**
 * Run `run` with `fetch` replaced by the replay of `exchanges`, and record every request with its
 * real headers. `env` is set for the run and removed after it. Fails when a request does not match
 * its exchange or an exchange goes unused.
 */
export async function captureWire<T>(
  exchanges: readonly ReplayExchange[],
  env: Readonly<Record<string, string>>,
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly WireRequest[] }> {
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  const replay = installReplayFetch({ exchanges });
  const replayFetch = globalThis.fetch;
  const raw: { method: string; url: string; headers: Record<string, string> }[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    raw.push({ method: (init?.method ?? "GET").toUpperCase(), url: String(input), headers });
    return replayFetch(input, init);
  }) as typeof fetch);
  try {
    const result = await run();
    replay.assertDone();
    return {
      result,
      requests: raw.map((request, index) => ({ ...request, recorded: replay.requests[index]! }))
    };
  } finally {
    globalThis.fetch = replayFetch;
    replay.restore();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * What the output block on each vendor page prints: run the page's example against the recorded
 * replies, with the key variable holding a placeholder that names it, and describe each request.
 * `env` sets any other variable the route reads (Azure's endpoint).
 */
export async function describeRun(
  keyVariable: string,
  model: string,
  example: () => Promise<{ readonly content: unknown }>,
  env: Readonly<Record<string, string>> = {}
): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await captureWire(
      weatherExchanges(model),
      { ...env, [keyVariable]: `<${keyVariable}>` },
      example
    );
    const lines: string[] = [];
    requests.forEach((request, index) => {
      const body = request.recorded.body;
      lines.push(`request ${index + 1}: ${request.method} ${request.url}`);
      if (index === 0) {
        for (const name of Object.keys(request.headers).sort()) {
          lines.push(`  ${name}: ${request.headers[name]}`);
        }
        const tools = request.recorded.view.tools.join(", ");
        const sent = JSON.stringify(body.model);
        lines.push(`  body: model ${sent}, tools [${tools}], stream ${String(body.stream)}`);
        lines.push(`        stream_options ${JSON.stringify(body.stream_options)}`);
      } else {
        const outputs = request.recorded.view.toolResults.map((toolResult) => toolResult.output);
        const sent = JSON.stringify(body.model);
        lines.push(`  body: model ${sent}, tool result ${outputs.join(", ")}`);
      }
    });
    lines.push(`answer: ${String(result.content)}`);
    return lines;
  } finally {
    console.log = print;
  }
}
