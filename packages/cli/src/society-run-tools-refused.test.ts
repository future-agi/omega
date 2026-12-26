/**
 * `omega society run` on a model that takes no tools: the provider refuses each request that offers some, so the
 * members work without them, are told so, and the report says they could not read the directory. Scripted, or a local
 * server; no other network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import {
  resolveSocietyModel,
  runSocietyRunSubcommand,
  type SocietyRunReport,
} from "./society-run-command.js";
import {
  callsFutureAgiGateway,
  declareFutureAgiRoute,
  withoutRefusedTools,
} from "./society/tools-refused.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-no-tools-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const OLLAMA =
  'Model provider m1 failed: 400 {"error":{"message":"registry.ollama.ai/library/m1 does not support tools","type":"api_error"}}';
const response: ModelResponse = {
  content: "Hi there, this is the full answer.",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
};

function refusing(message = OLLAMA) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "m1",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (request.tools.length > 0) throw new Error(message);
      return response;
    },
  };
  return { provider, requests };
}

const run = (provider: ModelProvider, args: readonly string[]) =>
  start(["--model", "ollama:m1", ...args], async () => ({ ok: true, provider, model: "m1" }));

async function start(
  args: readonly string[],
  resolveModel: typeof resolveSocietyModel,
  env: NodeJS.ProcessEnv = {},
) {
  let out = "";
  let err = "";
  const sink = (add: (chunk: string) => void) => ({
    write: (chunk: string) => {
      add(chunk);
      return true;
    },
  });
  const code = await runSocietyRunSubcommand(["--goal", "say hi", ...args], {
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home, ...env },
    resolveModel,
    workspaceRoot: home,
    isTty: false,
    // --member-copies starts only where somebody can answer a member's question; none is asked here.
    confirm: async () => false,
  });
  return { code, out, err };
}

// The first run loads the society stack, which alone takes several seconds.
describe("omega society run on a model that takes no tools", { timeout: 90_000 }, () => {
  it.each([
    ["fixed", ["--max-agents", "1"]],
    ["tree", ["--max-agents", "1"]],
    ["elastic", ["--max-agents", "1"]],
    ["fixed", []],
    ["tree", []],
  ])("--route %s %j answers without tools, and says so", async (route, more) => {
    const { provider, requests } = refusing();
    const { code, out, err } = await run(provider, ["--route", route, "--json", ...more]);
    expect(code, `${out}${err}`).toBe(0);
    const report = JSON.parse(out) as SocietyRunReport;
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report).not.toHaveProperty("error");
    expect(report.result).toContain("this is the full answer");
    expect(report.members.every((member) => member.status !== "failed")).toBe(true);
    expect(report.note).toContain("could not read this directory");
    const member = requests.find((request) =>
      String(request.messages[0]?.content).includes("you have none in this run"),
    );
    expect(member?.tools).toEqual([]);
  });

  it("prints the note without --json, and prints none when the model takes tools", async () => {
    const refused = await run(refusing().provider, ["--route", "tree", "--max-agents", "1"]);
    expect(refused.out).toMatch(
      /^ {2}Note {8}: the model takes no tools.*The first error: .*does not support tools/mu,
    );
    const taking: ModelProvider = { ...refusing().provider, generate: async () => response };
    const { out } = await run(taking, ["--route", "tree", "--max-agents", "1", "--json"]);
    expect(JSON.parse(out)).not.toHaveProperty("note");
  });

  it("with --member-copies the members need their tools, so the refusal fails the run", async () => {
    const { code, out } = await run(refusing().provider, [
      "--route",
      "fixed",
      "--member-copies",
      "--json",
    ]);
    expect(code).toBe(1);
    const report = JSON.parse(out) as SocietyRunReport;
    expect(report.error).toContain("does not support tools");
    expect(report).not.toHaveProperty("note");
  });
});

describe("callsFutureAgiGateway", () => {
  const ownServer = { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1", OMEGA_MODEL_API_KEY: "own" };
  const gateway = (rest: Partial<ModelProvider> = {}): ModelProvider => ({
    id: "m1",
    supports: ["text"],
    route: { providerId: "gateway", endpointId: "chat-completions", modelId: "m1" },
    generate: () => Promise.resolve(response),
    ...rest,
  });

  it("knows a managed provider and a declared route, whatever the settings say", () => {
    expect(callsFutureAgiGateway(gateway({ billingSource: "managed" }), ownServer)).toBe(true);
    const declared = gateway();
    declareFutureAgiRoute(declared.route!);
    expect(callsFutureAgiGateway(declared, ownServer)).toBe(true);
  });

  it("reads the settings for any other gateway route", () => {
    expect(callsFutureAgiGateway(gateway(), ownServer)).toBe(false);
    expect(callsFutureAgiGateway(gateway(), {})).toBe(true);
    const direct = { providerId: "openai", endpointId: "chat-completions", modelId: "m1" };
    expect(callsFutureAgiGateway(gateway({ route: direct }), {})).toBe(false);
  });
});

describe("withoutRefusedTools", () => {
  const request = {
    messages: [{ role: "system", content: "You are a member." }],
    tools: [{ name: "file_read" }],
    toolChoice: "auto",
  } as unknown as ModelRequest;

  it.each([
    OLLAMA,
    'Model provider m failed: 404 {"error":{"message":"No endpoints found that support tool use."}}',
    'Model provider m failed: 400 {"error":{"message":"`tool calling` is not supported with this model"}}',
    'Model provider m failed: 400 {"message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"}',
    'Model provider m failed: 500 {"error":{"message":"tools param requires --jinja flag"}}',
    "Model provider m failed: 400 Function calling is not enabled for this model",
    "Model provider m failed: 400 `tools` is not supported in this model. See the list of models.",
    "Model provider m failed: 400 Unsupported parameter: 'tools' is not supported with this model.",
    'Model provider m failed: 400 Invalid JSON payload received. Unknown name "tools": Cannot find field.',
    "Model provider m failed: 422 this deployment doesn't accept tool_calls",
    "Model provider m failed: 503 tool use has been disabled for this endpoint",
  ])("calls the model again without tools, and from then on only without: %s", async (message) => {
    const { provider, requests } = refusing(message);
    const model = withoutRefusedTools(provider);
    expect(model.refused()).toBe(false);
    expect(await model.provider.generate(request)).toBe(response);
    expect(await model.provider.generate(request)).toBe(response);
    expect(model.refused()).toBe(true);
    expect(requests.map((sent) => sent.tools.length)).toEqual([1, 0, 0]);
    expect(requests[1]).not.toHaveProperty("toolChoice");
  });

  it.each([
    "Model provider m failed: 400 tools.0.custom.input_schema: Field required",
    "Model provider m failed: 400 this model does not support tool_choice required",
    "Model provider m does not support required modalities: image",
  ])("control: words about something else are not a refusal of tools: %s", async (message) => {
    const { provider } = refusing(message);
    const model = withoutRefusedTools(provider);
    await model.provider.generate(request);
    expect(model.note()).not.toContain("the model takes no tools");
    expect(model.note()).toContain("a request with tools failed");
  });

  /** A provider's typed error, whose words say nothing about tools. */
  const badRequest = (status = 400, message = "extra inputs are not permitted") =>
    Object.assign(new Error(`Model provider m failed: ${status} ${message}`), { status });

  const withCause = (code: string) =>
    new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code }) });

  function failing(fail: (request: ModelRequest) => Error | undefined) {
    const sent: number[] = [];
    const generate = async (offer: ModelRequest) => {
      sent.push(offer.tools.length);
      const error = fail(offer);
      if (error !== undefined) throw error;
      return response;
    };
    const provider: ModelProvider = {
      id: "m",
      supports: ["text"],
      generate,
      stream: async function* (offer): AsyncIterable<ModelStreamEvent> {
        yield {
          kind: "model.stream.completed",
          response: await generate(offer),
        } as ModelStreamEvent;
      },
    };
    return { provider, sent };
  }
  const ask = {
    generate: async (provider: ModelProvider) => void (await provider.generate(request)),
    stream: async (provider: ModelProvider) => {
      for await (const _event of provider.stream!(request));
    },
  };

  it.each(["generate", "stream"] as const)(
    "a bad request that is answered without tools was about the tools, whatever it said, with %s",
    async (call) => {
      const { provider, sent } = failing((r) => (r.tools.length > 0 ? badRequest() : undefined));
      const model = withoutRefusedTools(provider);
      await ask[call](model.provider);
      await ask[call](model.provider);
      expect(sent).toEqual([1, 0, 0]);
      expect(model.refused()).toBe(true);
    },
  );

  it.each(["generate", "stream"] as const)(
    "control: a bad request that fails without tools too is thrown as it was, and tools are offered again, with %s",
    async (call) => {
      const { provider, sent } = failing((r) => badRequest(400, `with ${r.tools.length} tools`));
      const model = withoutRefusedTools(provider);
      await expect(ask[call](model.provider)).rejects.toThrow("with 1 tools");
      await expect(ask[call](model.provider)).rejects.toThrow("with 1 tools");
      expect(sent).toEqual([1, 0, 1, 0]);
      expect(model.note()).toBeUndefined();
    },
  );

  it.each([
    ["a refused key", badRequest(401)],
    ["a spent balance", badRequest(402)],
    ["a limit", badRequest(429)],
    ["refused content", badRequest(400, "blocked by the content_filter")],
    ["refused content sent as a 500", badRequest(500, "blocked by the content_filter")],
    ["a gateway's 502", badRequest(502, "Bad gateway: upstream closed the connection")],
    ["a gateway's 503", badRequest(503, "no worker took the request")],
    ["a gateway's 504", badRequest(504, "upstream timed out")],
    ["a time-out", Object.assign(new Error("no answer in 60 s"), { name: "TimeoutError" })],
    ["a time-out of the socket", withCause("UND_ERR_HEADERS_TIMEOUT")],
    ["a cut connection", withCause("UND_ERR_SOCKET")],
    ["a cancel", Object.assign(new Error("cancelled"), { name: "AbortError" })],
    ["a server that was not reached", withCause("ECONNREFUSED")],
  ])("control: %s is sent once", async (_name, error) => {
    const { provider, sent } = failing(() => error);
    await expect(withoutRefusedTools(provider).provider.generate(request)).rejects.toBe(error);
    expect(sent).toEqual([1]);
  });

  const whenOffered = (error: () => Error) => (offer: ModelRequest) =>
    offer.tools.length > 0 ? error() : undefined;

  it.each([
    ["403", () => badRequest(403, "Forbidden")],
    ["404", () => badRequest(404, "Not Found")],
    ["an error with no status", () => new Error("the stream carried an error: internal")],
  ])("whatever the refusal is, the call is answered without tools: %s", async (_name, error) => {
    for (const call of ["generate", "stream"] as const) {
      const { provider, sent } = failing(whenOffered(error));
      const model = withoutRefusedTools(provider);
      await ask[call](model.provider);
      await ask[call](model.provider);
      expect(sent).toEqual([1, 0, 0]);
      expect(model.note()).toContain("a request with tools failed");
    }
  });

  it.each(["generate", "stream"] as const)(
    "a member whose request with tools was cut has none in its next try, as its server may have crashed on them, with %s",
    async (call) => {
      const { provider, sent } = failing(whenOffered(() => withCause("ECONNRESET")));
      const model = withoutRefusedTools(provider);
      await expect(ask[call](model.provider)).rejects.toThrow("fetch failed");
      await ask[call](model.provider);
      expect(sent).toEqual([1, 0]);
      expect(model.note()).toContain("a request with tools failed");
    },
  );

  /** The request of one member, as core names its agent. */
  const by = (member: string) =>
    ({ ...request, agent: { name: `worker-${member}` } }) as unknown as ModelRequest;

  it.each(["generate", "stream"] as const)(
    "one HTTP 500 may be a stray fault: the call goes once more with its tools, and without them only after a second, with %s",
    async (call) => {
      const failure = () => badRequest(500, "Internal Server Error");
      const { provider, sent } = failing(whenOffered(failure));
      const model = withoutRefusedTools(provider);
      for (let nth = 0; nth < 3; nth += 1) await ask[call](model.provider);
      expect(sent).toEqual([1, 1, 0, 0, 0]);
      expect(model.note()).toContain("500 Internal Server Error");
    },
  );

  it("control: a stray HTTP 500 takes no tools from any call", async () => {
    let calls = 0;
    const { provider, sent } = failing(() => (++calls === 1 ? badRequest(500, "boom") : undefined));
    const model = withoutRefusedTools(provider);
    for (let call = 0; call < 3; call += 1) await model.provider.generate(request);
    expect(sent).toEqual([1, 1, 1, 1]);
    expect(model.refused()).toBe(false);
    expect(model.note()).toBeUndefined();
  });

  it.each([false, true])(
    "members that each get one HTTP 500 at the same moment keep their tools (nothing sent twice: %s)",
    async (sendOnce) => {
      let calls = 0;
      const { provider, sent } = failing(() =>
        ++calls <= 3 ? badRequest(500, "Internal Server Error") : undefined,
      );
      const model = withoutRefusedTools(provider, sendOnce);
      const all = () =>
        Promise.allSettled(["a", "b", "c"].map((name) => model.provider.generate(by(name))));
      const first = await all();
      expect(first.map(({ status }) => status)).toEqual(
        Array.from({ length: 3 }, () => (sendOnce ? "rejected" : "fulfilled")),
      );
      await all();
      expect(sent).toEqual(Array.from({ length: sendOnce ? 6 : 9 }, () => 1));
      expect(model.note()).toBeUndefined();
    },
  );

  it("an HTTP 500 on a model known to take tools goes once more, and a second one stands", async () => {
    let calls = 0;
    const { provider, sent } = failing(() => (++calls > 1 ? badRequest(500, "boom") : undefined));
    const model = withoutRefusedTools(provider);
    await model.provider.generate(request);
    await expect(model.provider.generate(request)).rejects.toThrow("boom");
    expect(sent).toEqual([1, 1, 1]);
  });

  it("when nothing is answered, the first error is the one that is thrown", async () => {
    let calls = 0;
    const { provider, sent } = failing(() => badRequest(500, `failure ${++calls}`));
    const model = withoutRefusedTools(provider);
    await expect(model.provider.generate(request)).rejects.toThrow("failure 1");
    expect(sent).toEqual([1, 1, 0]);
  });

  it("a request that is too long goes without tools for that call only, and the note says why", async () => {
    let calls = 0;
    const tooLong = badRequest(400, "maximum context length is 4096 tokens");
    const { provider, sent } = failing(() => (++calls === 1 ? tooLong : undefined));
    const model = withoutRefusedTools(provider);
    for (let call = 0; call < 2; call += 1) await model.provider.generate(request);
    expect(sent).toEqual([1, 0, 1]);
    expect(model.refused()).toBe(false);
    expect(model.note()).toContain("too long for the model");
    expect(model.note()).toContain("maximum context length is 4096 tokens");
    expect(model.note()).not.toContain("a request with tools failed");
  });

  it("control: a model that answers another member's tools meanwhile takes them", async () => {
    const sent: number[] = [];
    const model = withoutRefusedTools({
      ...refusing().provider,
      async generate(offer) {
        const nth = sent.push(offer.tools.length);
        // The first fails; the second, sent at the same time, is answered before the first is sent again.
        if (nth === 1) throw badRequest(400, "Bad request");
        if (offer.tools.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
        return response;
      },
    });
    const both = [model.provider.generate(request), model.provider.generate(request)];
    await Promise.all(both);
    await model.provider.generate(request);
    expect(sent.filter((tools) => tools > 0)).toHaveLength(3);
    expect(model.refused()).toBe(false);
  });

  it("a caller that stops reading at the answer leaves the same knowledge behind", async () => {
    const { provider, sent } = failing(whenOffered(() => badRequest(422, "no")));
    const model = withoutRefusedTools(provider);
    for (let call = 0; call < 2; call += 1)
      for await (const event of model.provider.stream!(request))
        if (event.kind === "model.stream.completed") break;
    expect(sent).toEqual([1, 0, 0]);
    expect(model.note()).toContain("a request with tools failed");
  });

  it("where nothing is sent twice, the call after a failed one goes without tools", async () => {
    const { provider, sent } = failing(whenOffered(() => badRequest(400, "Bad Request")));
    const model = withoutRefusedTools(provider, true);
    await expect(model.provider.generate(request)).rejects.toThrow("Bad Request");
    await model.provider.generate(request);
    expect(sent).toEqual([1, 0]);
  });

  it("where nothing is sent twice, only a member's second HTTP 500 takes the tools, or the first when it has no other try", async () => {
    for (const oneTry of [false, true]) {
      const { provider, sent } = failing(whenOffered(() => badRequest(500, "boom")));
      const model = withoutRefusedTools(provider, true, oneTry);
      const asking = { ...request, tools: [{ name: "ask_member" }] } as unknown as ModelRequest;
      const tries = oneTry ? 1 : 2;
      for (let nth = 0; nth < tries; nth += 1)
        await expect(model.provider.generate(asking)).rejects.toThrow("boom");
      await model.provider.generate(asking);
      expect(sent).toEqual([...Array.from({ length: tries }, () => 1), 0]);
    }
  });

  it("control: a model that has answered a call with tools takes them, so a later bad request is sent once", async () => {
    let calls = 0;
    const { provider, sent } = failing(() => (++calls > 1 ? badRequest() : undefined));
    const model = withoutRefusedTools(provider);
    await model.provider.generate(request);
    await expect(model.provider.generate(request)).rejects.toThrow("extra inputs");
    expect(sent).toEqual([1, 1]);
  });

  it("a model known to take no tools is offered none", async () => {
    const { provider, sent } = failing(() => undefined);
    const none = { ...provider, capabilities: { toolCalling: { value: "no" } } };
    const model = withoutRefusedTools(none as unknown as ModelProvider);
    await model.provider.generate(request);
    expect(sent).toEqual([0]);
    expect(model.note()).toContain("the model takes no tools");
  });

  it("does the same for a stream the model refuses before its first event", async () => {
    const sent: number[] = [];
    const model = withoutRefusedTools({
      ...refusing().provider,
      stream: async function* (offer): AsyncIterable<ModelStreamEvent> {
        sent.push(offer.tools.length);
        if (offer.tools.length > 0) throw new Error(OLLAMA);
        yield { kind: "model.stream.completed", response } as ModelStreamEvent;
      },
    });
    const kinds: string[] = [];
    for await (const event of model.provider.stream!(request)) kinds.push(event.kind);
    expect(kinds).toEqual(["model.stream.completed"]);
    expect(sent).toEqual([1, 0]);
  });
});

describe("a model that calls a tool and then refuses its result", () => {
  const user = (content: string) => ({ role: "user" as const, content });
  const exchange = [
    {
      role: "assistant" as const,
      content: "Reading it.",
      toolCalls: [{ id: "c1", name: "file_read", arguments: {} }],
    },
    { role: "tool" as const, name: "file_read", toolCallId: "c1", content: "hello" },
  ];
  const system = { role: "system" as const, content: "You are a member." };
  const asking = (messages: ModelRequest["messages"], tools = [{ name: "file_read" }]) =>
    ({ messages, tools }) as unknown as ModelRequest;
  const start = asking([system, user("Read it.")]);
  const after = asking([system, user("Read it."), ...exchange]);
  const holdsResult = (request: ModelRequest) =>
    request.messages.some((message) => message.role === "tool" || message.toolCalls !== undefined);

  /** Refuses every request that holds a tool's result, offered tools or not, and counts what it was sent. */
  function refusingResults(status = 400, make?: () => Error) {
    const sent: string[] = [];
    const requests: ModelRequest[] = [];
    const generate = async (request: ModelRequest) => {
      requests.push(request);
      sent.push(
        `${request.tools.length > 0 ? "tools" : "none"}${holdsResult(request) ? "+result" : ""}`,
      );
      const text = "Conversation roles must alternate user/assistant/user/assistant/...";
      if (holdsResult(request))
        throw (
          make?.() ??
          Object.assign(new Error(`Model provider m failed: ${status} ${text}`), { status })
        );
      return response;
    };
    const provider: ModelProvider = {
      id: "m",
      supports: ["text"],
      generate,
      stream: async function* (request): AsyncIterable<ModelStreamEvent> {
        yield {
          kind: "model.stream.completed",
          response: await generate(request),
        } as ModelStreamEvent;
      },
    };
    return { provider, sent, requests };
  }
  const ask = {
    generate: async (provider: ModelProvider, request: ModelRequest) =>
      void (await provider.generate(request)),
    stream: async (provider: ModelProvider, request: ModelRequest) => {
      for await (const _event of provider.stream!(request));
    },
  };

  it.each(["generate", "stream"] as const)(
    "does the part again from its first message, without the call and its result, with %s",
    async (call) => {
      const { provider, sent, requests } = refusingResults();
      const model = withoutRefusedTools(provider);
      await ask[call](model.provider, start);
      await ask[call](model.provider, after);
      expect(sent).toEqual(["tools", "tools+result", "none"]);
      expect(requests[2]!.messages.map((message) => message.role)).toEqual(["system", "user"]);
      expect(requests[2]!.messages[0]!.content).toContain("you have none in this run");
      expect(model.note()).toContain("could not read this directory");
      // Another member, and this one's next turn, whose history still holds the exchange.
      await ask[call](model.provider, start);
      await ask[call](model.provider, after);
      await ask[call](model.provider, asking([...after.messages, user("Go on.")], []));
      expect(sent.slice(3)).toEqual(["none", "none", "none"]);
      expect(requests.at(-1)!.messages.at(-1)!.content).toBe("Read it.\n\nGo on.");
    },
  );

  it("a request that offers no tools and holds a result is done again as well", async () => {
    const { provider, sent } = refusingResults(500);
    const model = withoutRefusedTools(provider);
    await model.provider.generate(asking(after.messages, []));
    expect(sent).toEqual(["none+result", "none+result", "none"]);
  });

  it("does not continue a stored response, which holds the exchange", async () => {
    const { provider, requests } = refusingResults();
    const responsesChain = { previousResponseId: "r1", newMessagesFrom: 3 };
    await withoutRefusedTools(provider).provider.generate({ ...after, responsesChain });
    expect(requests[0]).toHaveProperty("responsesChain");
    expect(requests[1]).not.toHaveProperty("responsesChain");
  });

  it("control: once a member got past a result, a later failure is thrown as it was", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      ...refusingResults().provider,
      async generate() {
        if (++calls > 1)
          throw Object.assign(new Error("Model provider m failed: 400 too long"), { status: 400 });
        return response;
      },
    };
    const model = withoutRefusedTools(provider);
    await model.provider.generate(after);
    await expect(model.provider.generate(after)).rejects.toThrow("too long");
    expect(calls).toBe(2);
  });

  it("a result that is too long: that member starts over, after several calls too, and the others keep their tools", async () => {
    const tooLong = () =>
      Object.assign(new Error("Model provider m failed: 400 prompt is too long"), { status: 400 });
    const of = (member: string, messages: ModelRequest["messages"]) =>
      ({ ...asking(messages), agent: { name: `worker-${member}` } }) as unknown as ModelRequest;
    for (const sendOnce of [false, true]) {
      let long = false;
      const sent: string[] = [];
      const model = withoutRefusedTools(
        {
          ...refusingResults().provider,
          async generate(request) {
            sent.push(
              request.tools.length === 0 ? "none" : holdsResult(request) ? "result" : "tools",
            );
            if (long && holdsResult(request)) throw tooLong();
            return response;
          },
        },
        sendOnce,
      );
      await model.provider.generate(of("a", after.messages)); // the model takes tools and their results
      long = true;
      await model.provider.generate(of("a", [...after.messages, ...exchange]));
      await model.provider.generate(of("b", start.messages));
      expect(sent).toEqual(["result", "result", "none", "tools"]);
      expect(model.refused()).toBe(false);
      expect(model.note()).toContain("too long for the model");
      expect(model.note()).toContain("prompt is too long");
    }
  });

  it("where no call is sent twice, a part whose result is refused starts over, unless the answer is about something else", async () => {
    for (const [status, oneTry] of [
      [400, false],
      [400, true],
      [500, true],
    ] as const) {
      const { provider, sent } = refusingResults(status);
      const model = withoutRefusedTools(provider, true, oneTry);
      const after = asking([system, user("Read it."), ...exchange], [{ name: "ask_member" }]);
      await model.provider.generate(after);
      expect(sent).toEqual(["tools+result", "none"]);
      expect(model.note()).toContain("starts its part over once, which is one more request");
      // Once: what the tools returned is not sent again.
      await model.provider.generate(after);
      expect(sent).toEqual(["tools+result", "none", "none"]);
    }
    const coded = Object.assign(new Error("refused"), {
      status: 400,
      gatewayCode: "model_not_found",
    });
    // On the elastic route a member has another try: one HTTP 500 stands, and the second starts the part over.
    const { provider: elastic, sent: tries } = refusingResults(500);
    const model = withoutRefusedTools(elastic, true);
    await expect(model.provider.generate(after)).rejects.toThrow("500");
    await model.provider.generate(after);
    expect(tries).toEqual(["tools+result", "tools+result", "none"]);
    const cut = new Error("the connection broke");
    for (const other of [refusingResults(400, () => cut), refusingResults(400, () => coded)]) {
      const model = withoutRefusedTools(other.provider, true);
      await expect(model.provider.generate(after)).rejects.toThrow();
      expect(other.sent).toEqual(["tools+result"]);
    }
  });
});

describe("a gateway call that is refused for its tools", { timeout: 90_000 }, () => {
  const key = ["sk", "agentcc", "society", "tools", "fixture", "12345678"].join("-");

  /** A local server that refuses every request that offers tools; `offered` holds how many tools each request had. */
  async function serving<T>(
    refusal: {
      status: number;
      message: string;
      dispatched?: string;
      /** Call this tool where it is offered, and refuse every request that holds its result, not the offers. */
      results?: boolean;
      /** From the first request that offers tools, refuse every one. */
      everything?: boolean;
    },
    work: (base: string, offered: number[]) => Promise<T>,
  ): Promise<T> {
    const offered: number[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const sent = JSON.parse(body) as {
        tools?: { function: { name: string } }[];
        stream?: boolean;
        messages: { role: string }[];
      };
      const tools = sent.tools?.length ?? 0;
      offered.push(tools);
      const { status, message, dispatched, results, everything } = refusal;
      const reads = sent.tools?.some((tool) => tool.function.name === "file_list") === true;
      const holds = sent.messages.some((one) => one.role === "tool" || "tool_calls" in one);
      const say = (code: number, type: string, text: string) => {
        const header = dispatched !== undefined ? { "x-agentcc-dispatched": dispatched } : {};
        res.writeHead(code, { "content-type": type, ...header });
        res.end(text);
      };
      const list = { name: "file_list", arguments: '{"path":"."}' };
      const call = { index: 0, id: "c1", type: "function", function: list };
      const calls = results === true && reads && !holds;
      const answer = calls
        ? { role: "assistant", content: null, tool_calls: [call] }
        : { role: "assistant", content: response.content };
      const finish_reason = calls ? "tool_calls" : "stop";
      const choice = { index: 0, message: answer, delta: answer, finish_reason };
      const reply = JSON.stringify({ id: "x", choices: [choice] });
      const refuses = everything === true ? offered.some((n) => n > 0) : tools > 0;
      if (results === true ? holds : refuses && status !== 200) {
        say(status, "application/json", JSON.stringify({ error: { message, type: "api_error" } }));
      } else if (sent.stream) {
        say(200, "text/event-stream", `data: ${reply}\n\ndata: [DONE]\n\n`);
      } else {
        say(200, "application/json", reply);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, offered);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const refusals = [
    { status: 400, message: "m does not support tools" },
    { status: 400, message: "m does not support tools", dispatched: "true" },
    { status: 400, message: "m does not support tools", dispatched: "false" },
  ];

  const args = ["--route", "fixed", "--max-agents", "1", "--json"];
  // The roles and the plan are asked for first, without tools.
  const fromMember = (offered: number[]) => offered.slice(offered.findIndex((tools) => tools > 0));
  /** Words no list of refusals holds. */
  const unknownWords = { status: 400, message: "extra inputs are not permitted" };
  /** The same with statuses that do not say that the request was a bad one. */
  const otherStatuses = [
    { status: 500, message: "Internal Server Error" },
    { status: 403, message: "Forbidden" },
    { status: 404, message: "Not Found" },
  ];

  it.each(
    refusals.flatMap((refusal) =>
      ["futureagi:some/model", "gateway:some/model", "core"].map((model) => ({
        model,
        ...refusal,
      })),
    ),
  )(
    "a member working alone is offered no tools, so its answer does not hang on them: %j",
    async ({ model, ...refusal }) => {
      await serving(refusal, async (base, offered) => {
        const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
        for (const route of ["fixed", "tree"]) {
          const flags = ["--route", route, "--max-agents", "1", "--json"];
          const { code, out, err } = await (model === "core"
            ? run(createProviderFromModel("futureagi:some/model", { env }), flags)
            : start(["--model", model, ...flags], resolveSocietyModel, env));
          expect(code, out).toBe(0);
          const report = JSON.parse(out) as SocietyRunReport;
          expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
          // Nothing failed, so the report stays as it was, and the sentence is on stderr.
          expect(report).not.toHaveProperty("note");
          expect(err.match(/offered no tools/gu), err).toHaveLength(1);
        }
        expect(offered.filter((tools) => tools > 0)).toEqual([]);
      });
    },
  );

  // Taken from the published @future-agi/omega@1.9.0 with this server; only the random node id is replaced.
  const answers = {
    fixed:
      "Hi there, this is the full answer.\n\n_Note: no usable plan came back for at least one team of this society, so that team ran the runtime's own fallback lanes, built from the request, instead of a plan._",
    tree: "Hi there, this is the full answer.",
  };
  const printed = (route: "fixed" | "tree") => `Society run  [route: ${route}]
  Goal        : say hi
  Model       : gateway
  Members (1):
    manager  agent-0-manager  ok
  Roles       : manager
  Usage       : 0 input tokens, 0 output tokens
  Terminated  : no (the run delivered its result)

Result:
${answers[route]}
`;
  const printedJson = (route: "fixed" | "tree") => `{
  "route": "${route}",
  "goal": "say hi",
  "model": "gateway",
  "members": [
    {
      "id": "agent-0-manager",
      "role": "manager",
      "nodeId": "node_0",
      "status": "ok"
    }
  ],
  "roles": [
    "manager"
  ],
  "result": ${JSON.stringify(answers[route])},
  "deliverable": true,
  "usage": {
    "inputTokens": 0,
    "outputTokens": 0
  },
  "terminatedBy": null
}
`;
  it.each(["fixed", "tree"] as const)(
    "--route %s: a run in which nothing fails prints on stdout what 1.9.0 printed",
    async (route) => {
      await serving({ status: 200, message: "" }, async (base) => {
        const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
        const flags = ["--model", "gateway:some/model", "--route", route, "--max-agents", "1"];
        const text = await start(flags, resolveSocietyModel, env);
        expect(text.out).toBe(printed(route));
        expect(text.err).toContain("  [society] a member working alone through the Future AGI");
        const json = await start([...flags, "--json"], resolveSocietyModel, env);
        expect(json.out.replace(/"node_[0-9a-f-]{36}"/gu, '"node_0"')).toBe(printedJson(route));
        expect([text.code, json.code]).toEqual([0, 0]);
      });
    },
  );

  it.each([refusals[0]!, unknownWords, ...otherStatuses])(
    "--route elastic with one member: the part is done again without tools: %j",
    async (refusal) => {
      await serving(refusal, async (base, offered) => {
        const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
        const flags = ["--model", "gateway:some/model", "--route", "elastic", "--max-agents", "1"];
        const { code, out } = await start([...flags, "--json"], resolveSocietyModel, env);
        expect(
          offered.filter((tools) => tools > 0),
          out,
        ).toHaveLength(refusal.status === 500 ? 2 : 1);
        expect(code).toBe(0);
        expect((JSON.parse(out) as SocietyRunReport).note).toContain(
          "could not read this directory",
        );
      });
    },
  );

  it("--route elastic: a gateway that answers every call with 403 is asked in one more round, without tools", async () => {
    const refusal = { status: 403, message: "Forbidden", everything: true };
    await serving(refusal, async (base, offered) => {
      const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
      const flags = ["--model", "gateway:some/model", "--route", "elastic", "--json"];
      const { code } = await start(flags, resolveSocietyModel, env);
      const [withTools, ...later] = fromMember(offered);
      expect(code).toBe(1);
      expect(withTools).toBeGreaterThan(0);
      // The second round: its plan, and the part.
      expect(later).toEqual([0, 0]);
    });
  });

  const teams = [
    ["fixed", []],
    ["fixed", ["--max-agents", "1"]],
    ["tree", []],
    ["tree", ["--max-agents", "1"]],
    ["elastic", []],
    ["elastic", ["--max-agents", "1"]],
  ] as const;
  it.each(
    teams.flatMap(([route, size]) =>
      [
        {
          status: 400,
          message: "Only user, assistant and system roles are supported!",
          gateway: false,
        },
        {
          status: 500,
          message: "Conversation roles must alternate user/assistant/...",
          gateway: false,
        },
        {
          status: 400,
          message: "Only user, assistant and system roles are supported!",
          gateway: true,
        },
        { status: 500, message: "Internal Server Error", gateway: true },
      ].map((refusal) => ({ route, size, ...refusal })),
    ),
  )(
    "a server that calls a tool and refuses its result does not end the run: %j",
    async ({ route, size, gateway, ...refusal }) => {
      await serving({ ...refusal, results: true }, async (base) => {
        const env = gateway
          ? { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base }
          : { OMEGA_MODEL_BASE_URL: base };
        const flags = ["--model", "gateway:m", "--route", route, ...size, "--json"];
        const { code, out, err } = await start(flags, resolveSocietyModel, env);
        expect(code, `${out}${err}`).toBe(0);
        const report = JSON.parse(out) as SocietyRunReport;
        expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
        // Alone on these routes of the gateway it was offered none, so nothing failed: that is said on stderr.
        const alone = gateway && route !== "elastic" && size.length > 0;
        expect(alone ? err : report.note).toContain("could not read this directory");
        expect(report.note === undefined).toBe(alone);
      });
    },
  );

  it("a model of the gateway that takes tools: a team's members get them", async () => {
    // Nothing is refused: every request is answered, whatever it offers.
    await serving({ status: 200, message: "" }, async (base, offered) => {
      const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
      const flags = ["--model", "gateway:some/model", "--route", "tree", "--json"];
      const { code, out } = await start(flags, resolveSocietyModel, env);
      expect(code, out).toBe(0);
      expect(Math.max(...offered)).toBeGreaterThan(4); // the read tools, and the asks between members
      expect(JSON.parse(out)).not.toHaveProperty("note");
    });
  });

  it.each([
    ["elastic", 0],
    ["fixed", 1], // these routes do not give the failed part to another member
    ["tree", 1],
  ])(
    "--route %s: after one refused member call the run goes on without tools, exit %i",
    async (route, exit) => {
      await serving(refusals[0]!, async (base, offered) => {
        const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
        const flags = ["--model", "futureagi:some/model", "--route", route, "--json"];
        const { code, out } = await start(flags, resolveSocietyModel, env);
        expect(
          offered.filter((tools) => tools > 0),
          out,
        ).toHaveLength(1);
        expect(code).toBe(exit);
        expect((JSON.parse(out) as SocietyRunReport).note).toContain("the model takes no tools");
      });
    },
  );

  it.each([refusals[0]!, unknownWords, ...otherStatuses])(
    "control: a run on your own server behind the gateway backend sends it again without tools: %j",
    async (refusal) => {
      await serving(refusal, async (base, offered) => {
        const env = { OMEGA_MODEL_BASE_URL: base };
        const model = ["--model", "gateway:m"];
        const { code, out } = await start([...model, ...args], resolveSocietyModel, env);
        // One HTTP 500 may be a stray fault, so that request goes once more as it was.
        expect(fromMember(offered), out).toEqual(refusal.status === 500 ? [4, 4, 0] : [4, 0]);
        expect(code).toBe(0);
        expect((JSON.parse(out) as SocietyRunReport).note).toContain(
          "could not read this directory",
        );
      });
    },
  );

  const request = {
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "file_read", description: "Read", inputSchema: { type: "object" } }],
    modalities: ["text"],
  } as unknown as ModelRequest;
  const calls = {
    generate: async (provider: ModelProvider) => void (await provider.generate(request)),
    stream: async (provider: ModelProvider) => {
      for await (const _event of provider.stream!(request));
    },
  };

  it.each(
    refusals.flatMap((refusal) =>
      (["generate", "stream"] as const).map((call) => ({ call, ...refusal })),
    ),
  )("is not sent again without tools: %j", async ({ call, ...refusal }) => {
    await serving(refusal, async (base, offered) => {
      const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
      const model = withoutRefusedTools(createProviderFromModel("futureagi:some/model", { env }));
      await expect(calls[call](model.provider)).rejects.toThrow();
      expect(offered).toEqual([1]);
      await calls[call](model.provider);
      expect(offered).toEqual([1, 0]);
    });
  });

  it.each(["generate", "stream"] as const)(
    "control: the same refusal from a model's own server is, with %s",
    async (call) => {
      await serving({ ...refusals[0]!, dispatched: "true" }, async (base, offered) => {
        const direct = new ChatCompletionsCompatibleProvider({
          id: "m",
          model: "m",
          apiKey: "fake",
          baseUrl: base,
        });
        const model = withoutRefusedTools(direct);
        await calls[call](model.provider);
        expect(offered).toEqual([1, 0]);
        expect(model.refused()).toBe(true);
      });
    },
  );
});
