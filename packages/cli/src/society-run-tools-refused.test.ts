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
import { withoutRefusedTools } from "./society/tools-refused.js";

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
    expect(refused.out).toMatch(/^ {2}Note {8}: the model takes no tools/mu);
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
    "Model provider m failed: 429 rate limited",
  ])("control: another error is thrown as it was: %s", async (message) => {
    const { provider, requests } = refusing(message);
    const model = withoutRefusedTools(provider);
    await expect(model.provider.generate(request)).rejects.toThrow(message);
    expect(requests).toHaveLength(1);
    expect(model.refused()).toBe(false);
  });

  /** A provider's typed error, whose words say nothing about tools. */
  const badRequest = (status = 400, message = "extra inputs are not permitted") =>
    Object.assign(new Error(`Model provider m failed: ${status} ${message}`), { status });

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
    ["an unknown model", badRequest(404)],
    ["a limit", badRequest(429)],
    ["refused content", badRequest(400, "blocked by the content_filter")],
  ])("control: %s is sent once", async (_name, error) => {
    const { provider, sent } = failing(() => error);
    await expect(withoutRefusedTools(provider).provider.generate(request)).rejects.toBe(error);
    expect(sent).toEqual([1]);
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

describe("a gateway call that is refused for its tools", { timeout: 90_000 }, () => {
  const key = ["sk", "agentcc", "society", "tools", "fixture", "12345678"].join("-");

  /** A local server that refuses every request that offers tools; `offered` holds how many tools each request had. */
  async function serving<T>(
    refusal: { status: number; message: string; dispatched?: string },
    work: (base: string, offered: number[]) => Promise<T>,
  ): Promise<T> {
    const offered: number[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const sent = JSON.parse(body) as { tools?: unknown[]; stream?: boolean };
      const tools = sent.tools?.length ?? 0;
      offered.push(tools);
      const { status, message, dispatched } = refusal;
      const say = (code: number, type: string, text: string) => {
        const header = dispatched !== undefined ? { "x-agentcc-dispatched": dispatched } : {};
        res.writeHead(code, { "content-type": type, ...header });
        res.end(text);
      };
      const answer = { role: "assistant", content: response.content };
      const choice = { index: 0, message: answer, delta: answer, finish_reason: "stop" };
      const reply = JSON.stringify({ id: "x", choices: [choice] });
      if (tools > 0 && status !== 200) {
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
          const { code, out } = await (model === "core"
            ? run(createProviderFromModel("futureagi:some/model", { env }), flags)
            : start(["--model", model, ...flags], resolveSocietyModel, env));
          expect(code, out).toBe(0);
          const report = JSON.parse(out) as SocietyRunReport;
          expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
          expect(report.note).toContain("offered no tools");
        }
        expect(offered.filter((tools) => tools > 0)).toEqual([]);
      });
    },
  );

  it.each([refusals[0]!, unknownWords])(
    "--route elastic with one member: the part is done again without tools: %j",
    async (refusal) => {
      await serving(refusal, async (base, offered) => {
        const env = { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: base };
        const flags = ["--model", "gateway:some/model", "--route", "elastic", "--max-agents", "1"];
        const { code, out } = await start([...flags, "--json"], resolveSocietyModel, env);
        expect(
          offered.filter((tools) => tools > 0),
          out,
        ).toHaveLength(1);
        expect(code).toBe(0);
        expect((JSON.parse(out) as SocietyRunReport).note).toContain("the model takes no tools");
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

  it.each([refusals[0]!, unknownWords])(
    "control: a run on your own server behind the gateway backend sends it again without tools: %j",
    async (refusal) => {
      await serving(refusal, async (base, offered) => {
        const env = { OMEGA_MODEL_BASE_URL: base };
        const model = ["--model", "gateway:m"];
        const { code, out } = await start([...model, ...args], resolveSocietyModel, env);
        expect(fromMember(offered), out).toEqual([4, 0]);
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
