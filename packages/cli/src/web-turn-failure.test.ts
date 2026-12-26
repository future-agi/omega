import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { webTurnFailure } from "./web-turn-failure.js";

const providerError = (status: number, body: unknown): Error =>
  Object.assign(
    new Error(
      `Model provider some-model failed: ${String(status)} ${typeof body === "string" ? body : JSON.stringify(body)}`,
    ),
    { status }, // as ModelProviderHttpError carries it
  );
const openaiBody = (message: string): unknown => ({
  error: { message, type: "invalid_request_error" },
});

describe("webTurnFailure", () => {
  const gateway = (error: unknown) => webTurnFailure(error, { backend: "gateway", env: {} });

  it.each([
    [
      401,
      "invalid api key",
      /^The model endpoint refused the key \(401: invalid api key\)\. Set OMEGA_MODEL_API_KEY to a valid key, then start omega web again\. See https/,
    ],
    [402, "pay first", /no credit or quota left \(402: pay first\)/],
    [
      404,
      "no such model",
      /did not find the address or the model \(404: no such model\)\. Check that OMEGA_MODEL_BASE_URL .* and that OMEGA_MODEL /,
    ],
    [429, "slow down", /limiting how often it answers \(429: slow down\)\. Wait a minute/],
    [429, "You exceeded your current quota", /no credit or quota left/],
    [500, "exploded", /failed while it answered \(500: exploded\)\. Send the message again/],
    [503, "busy", /overloaded or down \(503: busy\)/],
    [400, "bad field", /^The model endpoint refused the request \(400: bad field\)\.$/],
  ])(
    "an endpoint's %d (%s) says what to do, and the status stays 500",
    (status, reason, message) => {
      const failure = gateway(providerError(status, openaiBody(reason)));
      expect(failure.status).toBe(500);
      expect(failure.message).toMatch(message);
      expect(failure.message).not.toContain("{");
    },
  );

  it("names the vendor and its own key variable, and shows no page of HTML", () => {
    const refused = webTurnFailure(providerError(401, openaiBody("wrong key")), {
      backend: "openai",
      env: {},
    });
    expect(refused.message).toMatch(
      /^OpenAI refused the key \(401: wrong key\)\. Set OPENAI_API_KEY to a valid key/,
    );
    expect(gateway(providerError(502, "<html><body>Bad gateway</body></html>")).message).toMatch(
      /\(502\)/,
    );
  });

  it("names no key for a vendor that takes none", () => {
    const refused = webTurnFailure(providerError(403, openaiBody("not allowed")), {
      backend: "ollama",
      env: {},
    });
    expect(refused).toEqual({
      status: 500,
      message: expect.stringMatching(/refused the request \(403: not allowed\)\.$/),
    });
  });

  it("keeps the text of an error that did not come from a model call, and reads one behind a wrapper", () => {
    expect(gateway(new Error("The run used its whole budget."))).toEqual({
      status: 500,
      message: "The run used its whole budget.",
    });
    expect(
      gateway(new Error("All routes failed.", { cause: providerError(401, openaiBody("no")) }))
        .message,
    ).toContain("OMEGA_MODEL_API_KEY");
  });
});

describe("omega web: a turn that fails", () => {
  let endpoint: Server | undefined;
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    endpoint?.closeAllConnections();
    endpoint?.close();
    handle = endpoint = undefined;
  });

  /** A web server whose model endpoint answers with `reply`; without one, nothing listens at its address. */
  async function start(reply?: (res: ServerResponse) => void): Promise<void> {
    endpoint = createServer((req, res) => {
      req.resume();
      reply?.(res);
    });
    await new Promise<void>((resolve) => endpoint!.listen(0, "127.0.0.1", resolve));
    const { port } = endpoint.address() as AddressInfo;
    if (reply === undefined) await new Promise((resolve) => endpoint!.close(resolve));
    handle = await createWebChatServer({
      backend: "gateway",
      env: {
        OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${String(port)}/v1`,
        OMEGA_MODEL: "m",
        OMEGA_MODEL_API_KEY: "k",
      },
    });
  }
  const call = (route: string, body?: unknown): Promise<Response> =>
    fetch(`${handle!.url}${route}`, {
      headers: { cookie: handle!.cookie },
      ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  const traces = async (): Promise<Array<Record<string, unknown>>> =>
    ((await (await call("/api/traces")).json()) as { traces: Array<Record<string, unknown>> })
      .traces;
  const refuse = (res: ServerResponse): void => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify(openaiBody("no such key")));
  };

  /** Reads a stream as a program written for the documented route does: `data:` lines, until `done` or `error`. */
  async function readStream(answer: Response): Promise<Array<Record<string, unknown>>> {
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    return (await answer.text())
      .split("\n\n")
      .filter((frame) => frame !== "")
      .map((frame) => {
        expect(frame).toMatch(/^data: /);
        return JSON.parse(frame.slice("data: ".length)) as Record<string, unknown>;
      });
  }

  it("says what to change: 500 on the chat route, an error frame on the stream, and both are in the traces", async () => {
    await start(refuse);
    const reason = expect.stringMatching(
      /refused the key \(401: no such key\)\. Set OMEGA_MODEL_API_KEY/,
    );
    const answer = await call("/api/chat", { message: "question 0", sessionId: "s" });
    expect(answer.status).toBe(500);
    expect(await answer.json()).toEqual({ error: reason });
    // The stream also ends in a frame when the turn fails before its first text.
    const streamed = await call("/api/chat/stream", { message: "question 1", sessionId: "s" });
    expect(await readStream(streamed)).toEqual([{ error: reason }]);
    const entry = {
      runId: expect.stringMatching(/./),
      sessionId: "s",
      reply: "",
      tools: [],
      error: reason,
    };
    const listed = await traces();
    expect(listed).toMatchObject([
      { ...entry, input: "question 1" },
      { ...entry, input: "question 0" },
    ]);
    expect(listed[0]!.runId).not.toBe(listed[1]!.runId);
  });

  it("names the address that cannot be reached and the setting that holds it, in an eval too", async () => {
    await start();
    const unreachable =
      /Could not reach 127\.0\.0\.1:\d+: the connection was refused[\s\S]*OMEGA_MODEL_BASE_URL/;
    expect(
      ((await (await call("/api/chat", { message: "hello" })).json()) as { error: string }).error,
    ).toMatch(unreachable);
    const scored = (await (await call("/api/eval", { cases: [{ input: "hello" }] })).json()) as {
      eval: { results: Array<{ error?: string }> };
    };
    expect(scored.eval.results[0]!.error).toMatch(unreachable);
  }, 40_000); // a refused connection is tried again before the turn fails

  it("ends a stream that had begun with the reason, and shows failures in the page", async () => {
    await start((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "The answer " } }] })}\n\n`,
      );
      setTimeout(() => res.destroy(), 50);
    });
    const frames = await readStream(await call("/api/chat/stream", { message: "hello" }));
    expect(frames.at(-1)).toEqual({
      error: expect.stringContaining(
        "The connection to the model endpoint broke before the answer was complete.",
      ),
    });
    expect((await traces())[0]).toMatchObject({
      error: expect.stringContaining("broke before the answer was complete"),
    });
    expect(await (await call("/")).text()).toContain(
      'if (r.error) appendIconText(a, "✗", "fail", " " + r.error);',
    );
  });
});
