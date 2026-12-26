import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { loadCustomProviders } from "../chat/custom-providers/with-overlay.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { ModelPolicyRefusedError } from "../model-policy.js";
import { tryCustomProvider } from "./custom-provider-check.js";
import { OmegaProviderStore } from "./provider-store.js";
import { providersCommand } from "./providers-command.js";

// `omega provider check <id> --live` for a provider of the person's own, against a server on this computer. What it
// sends is compared with what a real chat turn sends to the same server.

type Body = Record<string, unknown>;
interface Request {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Body;
}

let home: string;
let server: Server;
let address: string;
let requests: Request[];
/** What the server does in place of an answer; undefined lets it answer. */
let instead: ((request: Request, response: ServerResponse) => boolean) | undefined;
const saved = process.env;

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-custom-check-"));
  mkdirSync(path.join(home, "work"));
  requests = [];
  instead = undefined;
  server = createServer((incoming, response) => {
    let text = "";
    incoming.on("data", (chunk) => (text += chunk));
    incoming.on("end", () => {
      const request = {
        url: incoming.url ?? "",
        headers: incoming.headers,
        body: JSON.parse(text || "{}") as Body,
      };
      requests.push(request);
      if (instead?.(request, response) !== true) answer(request, response, "stop");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env = {
    PATH: saved.PATH,
    HOME: home,
    OMEGA_HOME: home,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    LAB_KEY: "lab-key-value-0001",
    LAB_TEAM: "team-value-0002",
  };
  settings("providers.json", {
    providers: [
      {
        id: "lab",
        kind: "openai-compatible",
        baseUrl: `${address}/v1`,
        apiKeyEnv: "LAB_KEY",
        defaultModel: "small",
      },
      {
        id: "labant",
        kind: "anthropic",
        baseUrl: address,
        apiKeyEnv: "LAB_KEY",
        defaultModel: "claude-opus-4-8",
      },
    ],
  });
  settings("models.json", {
    providers: {
      own: {
        baseUrl: `${address}/v1`,
        auth: { env: "LAB_KEY" },
        defaultModel: "medium/v2",
        headers: { "x-lab-team": { env: "LAB_TEAM" }, "x-lab-place": "north" },
      },
    },
  });
});

afterEach(async () => {
  process.env = saved;
  setManagedSettingsSystemPathForTests(undefined);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
});

function settings(file: string, content: object): void {
  writeFileSync(path.join(home, file), JSON.stringify(content), { mode: 0o600 });
}

/** One streamed answer in the protocol the request was made in, with what `gives` names, ended with `finish`. */
function answer(
  request: Request,
  response: ServerResponse,
  finish: "stop" | "length" | "declined",
  gives: "text" | "a tool call" | "blank text" | "nothing" = "text",
): void {
  const text = gives === "text" ? "ok" : gives === "blank text" ? " \n" : undefined;
  const tool = gives === "a tool call" ? { name: "read_note", input: '{"title":"a"}' } : undefined;
  response.writeHead(200, { "content-type": "text/event-stream" });
  const event = (data: object, type?: string) =>
    response.write(
      `${type === undefined ? "" : `event: ${type}\n`}data: ${JSON.stringify(type === undefined ? data : { type, ...data })}\n\n`,
    );
  if (request.url.endsWith("/messages")) {
    event(
      {
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          content: [],
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      },
      "message_start",
    );
    if (text !== undefined) {
      event({ index: 0, content_block: { type: "text", text: "" } }, "content_block_start");
      event({ index: 0, delta: { type: "text_delta", text } }, "content_block_delta");
      event({ index: 0 }, "content_block_stop");
    }
    if (tool !== undefined) {
      const block = { type: "tool_use", id: "t", name: tool.name, input: {} };
      event({ index: 0, content_block: block }, "content_block_start");
      const delta = { type: "input_json_delta", partial_json: tool.input };
      event({ index: 0, delta }, "content_block_delta");
      event({ index: 0 }, "content_block_stop");
    }
    event(
      {
        delta: {
          stop_reason: {
            length: "max_tokens",
            declined: "refusal",
            stop: tool ? "tool_use" : "end_turn",
          }[finish],
        },
        usage: { output_tokens: 1 },
      },
      "message_delta",
    );
    event({}, "message_stop");
  } else if (request.url.endsWith("/responses")) {
    const message = {
      type: "message",
      id: "m",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    const call = { type: "function_call", id: "f", call_id: "t", name: tool?.name };
    const output = [
      ...(text === undefined ? [] : [message]),
      ...(tool === undefined ? [] : [{ ...call, arguments: tool.input }]),
    ];
    const reason = { length: "max_output_tokens", declined: "content_filter", stop: "" }[finish];
    const cut =
      reason !== ""
        ? { status: "incomplete", incomplete_details: { reason } }
        : { status: "completed" };
    event(
      { response: { id: "r", object: "response", status: "in_progress", output: [] } },
      "response.created",
    );
    if (text !== undefined) {
      event(
        { output_index: 0, content_index: 0, item_id: "m", delta: text },
        "response.output_text.delta",
      );
    }
    for (const item of output) event({ output_index: 0, item }, "response.output_item.done");
    event(
      {
        response: {
          id: "r",
          object: "response",
          ...cut,
          output,
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
        },
      },
      reason !== "" ? "response.incomplete" : "response.completed",
    );
  } else {
    const calls = tool && [
      { index: 0, id: "t", type: "function", function: { name: tool.name, arguments: tool.input } },
    ];
    const delta = {
      role: "assistant",
      ...(text === undefined ? {} : { content: text }),
      ...(calls === undefined ? {} : { tool_calls: calls }),
    };
    event({ id: "c", choices: [{ index: 0, delta, finish_reason: null }] });
    const ended = finish === "declined" ? "content_filter" : finish;
    event({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: ended }] });
    response.write("data: [DONE]\n\n");
  }
  response.end();
}

const refuse =
  (status: number, message: string, headers: Record<string, string> = {}) =>
  (_request: Request, response: ServerResponse) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify({ error: { message } }));
    return true;
  };

async function check(...args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await providersCommand(["check", ...args], {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    env: process.env,
    store: new OmegaProviderStore({ dir: home, env: {} }),
    cacheDir: home,
  });
  return { code, out: out.join(""), err: err.join("") };
}

/** The request a real chat turn makes. */
async function chatRequest(backend: string, model?: string): Promise<Request> {
  expect(await chatExit(backend, model)).toBe(0);
  return requests.pop()!;
}

/** The exit code of a real chat turn. */
async function chatExit(backend: string, model?: string): Promise<number> {
  const workspace = path.join(home, "work");
  const args = [
    "--workspace",
    workspace,
    "--backend",
    backend,
    ...(model === undefined ? [] : ["--model", model]),
    "hi",
  ];
  const stdout = { write: () => true } as never;
  return await chatCommand(args, { env: process.env, workspace, oneShot: true, stdout } as never);
}

const LIMITS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

describe("omega provider check <own provider> --live", () => {
  it.each([
    ["chat completions", "lab", undefined, "/v1/chat/completions"],
    ["responses", "lab", "gpt-5.4", "/v1/responses"],
    ["Anthropic messages", "labant", undefined, "/v1/messages"],
    ["a provider of models.json", "own", undefined, "/v1/chat/completions"],
    ["a reasoning model of models.json", "own", "gpt-5.4", "/v1/responses"],
  ])(
    "%s: one small request with the fields and headers of a chat turn",
    async (_name, id, model, url) => {
      const chat = await chatRequest(id, model);
      requests = [];
      const { code, out, err } = await check(model === undefined ? id : `${id}/${model}`, "--live");
      expect(code, out + err).toBe(0);
      expect(out).toMatch(
        new RegExp(
          `^active {2}${id}/\\S+ {2}(?:url=\\S+ {2})?credential=env \\(LAB_KEY\\) {2}\\(${id} answered a small request`,
          "u",
        ),
      );
      expect(requests).toHaveLength(1);
      const sent = requests[0]!;
      expect(sent.url).toBe(url);
      expect(chat.url).toBe(url);
      expect(Object.keys(sent.body).sort()).toEqual(Object.keys(chat.body).sort());
      for (const key of [
        "model",
        "stream",
        "stream_options",
        "store",
        "include",
        "reasoning",
        "reasoning_effort",
        "thinking",
        "output_config",
      ]) {
        expect(sent.body[key], key).toEqual(chat.body[key]);
      }
      const limits = LIMITS.filter((key) => Object.hasOwn(sent.body, key)).map(
        (key) => sent.body[key],
      );
      expect(limits).toEqual([256]);
      expect(sent.body["tools"]).toHaveLength(1);
      const headers = Object.keys(chat.headers).filter((name) => !name.startsWith("x-stainless"));
      expect(headers.filter((name) => !Object.hasOwn(sent.headers, name))).toEqual([]);
    },
    60_000,
  );

  describe.each([
    ["chat completions", "lab"],
    ["responses", "lab/gpt-5.4"],
    ["Anthropic messages", "labant"],
  ])("%s: what counts as an answer", (_name, reference) => {
    it.each([
      ["a tool call", "stop"],
      ["text", "length"],
      ["nothing", "length"],
    ] as const)("%s, ended with %s, does", async (gives, finish) => {
      instead = (request, response) => (answer(request, response, finish, gives), true);
      const { code, out } = await check(reference, "--live");
      expect(code, out).toBe(0);
      expect(out).toMatch(/^active {2}/u);
    });

    it("a reply without text that a filter ended counts as it does in a chat turn", async () => {
      instead = (request, response) => (answer(request, response, "declined", "nothing"), true);
      const { code, out } = await check(reference, "--live");
      const [id, model] = reference.split("/");
      expect(await chatExit(id!, model), out).toBe(code);
      // Omega treats a filtered reply of the responses route as an error, in chat and here.
      if (reference === "lab/gpt-5.4") {
        expect(code).toBe(1);
        expect(out).toMatch(/^failed {2}/u);
        expect(out).toContain(" answered 200, but a filter stopped the reply.");
        return;
      }
      expect(code, out).toBe(0);
      expect(out).toMatch(/^active {2}/u);
      expect(out).toContain(
        " answered a small request, but its model or a filter declined the question: 200)",
      );
    });

    it.each(["nothing", "blank text"] as const)("%s does not", async (gives) => {
      instead = (request, response) => (answer(request, response, "stop", gives), true);
      const { code, out } = await check(reference, "--live");
      expect(code).toBe(1);
      expect(out).toMatch(/^failed {2}/u);
      expect(out).toContain(
        " answered 200, but with an empty reply: no text and no tool call. A chat turn fails on such a reply.",
      );
    });
  });

  it.each(["lab/gpt-5.4", "lab"])(
    "%s: sends the effort of OMEGA_REASONING_EFFORT as chat does",
    async (reference) => {
      process.env.OMEGA_REASONING_EFFORT = "high";
      const chat = await chatRequest("lab", reference.slice("lab/".length) || undefined);
      expect((await check(reference, "--live")).code).toBe(0);
      const effort = ({ body }: Request) => [body["reasoning"], body["reasoning_effort"]];
      expect(JSON.stringify(effort(chat))).toContain("high");
      expect(effort(requests.at(-1)!)).toEqual(effort(chat));
    },
  );

  it("takes the longest provider id that fits, since an id can hold a slash", async () => {
    const provider = {
      kind: "openai-compatible",
      baseUrl: `${address}/v1`,
      apiKeyEnv: "LAB_KEY",
      defaultModel: "small",
    };
    settings("providers.json", {
      providers: [
        { id: "lab", ...provider },
        { id: "lab/east", ...provider },
      ],
    });
    expect((await check("lab/east/big", "--live")).out).toContain("active  lab/east/big ");
    expect(requests.at(-1)!.body["model"]).toBe("big");
    expect((await check("lab/west", "--live")).out).toContain("active  lab/west ");
    expect(requests.at(-1)!.body["model"]).toBe("west");
  });

  it.each([
    ["no /responses route", [], ["/v1/responses", "/v1/chat/completions"]],
    [
      "no /responses route and no prompt_cache_key",
      ["prompt_cache_key"],
      ["/v1/responses", "/v1/chat/completions", "/v1/chat/completions"],
    ],
  ])(
    "sends the request again as chat does to an endpoint with %s",
    async (_name, refused, urls) => {
      instead = (request, response) =>
        request.url.endsWith("/responses")
          ? refuse(404, "Not Found")(request, response)
          : refused.some((name) => name in request.body) &&
            refuse(400, `Unsupported parameter: ${refused[0]}`)(request, response);
      const { code, out } = await check("lab/gpt-5.4", "--live");
      expect(code, out).toBe(0);
      expect(requests.map(({ url }) => url)).toEqual(urls);
      for (const { body } of requests)
        expect(LIMITS.filter((key) => key in body).map((key) => body[key])).toEqual([256]);
    },
  );

  it("does not take a stream that only ends for an answer", async () => {
    instead = (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
      return true;
    };
    const { code, out } = await check("lab", "--live");
    expect(code).toBe(1);
    expect(out).toContain("lab answered 200, but with an empty reply");
  });

  it("does not take a page or an empty object for a model's answer", async () => {
    for (const body of ["<html>welcome</html>", "{}"]) {
      instead = (_request, response) => (
        response.writeHead(200, { "content-type": "text/html" }).end(body), true
      );
      const { code, out } = await check("lab", "--live");
      expect(code).toBe(1);
      expect(out).toContain(
        "failed  lab/small  credential=env (LAB_KEY)\nlab answered 200, but not with a complete model reply.",
      );
      expect(out).toContain("Diagnosis: route=lab/small · status=HTTP 200 ·");
    }
  });

  it("says that nothing was sent when the key cannot stand in a header", async () => {
    process.env.LAB_KEY = "lab-key\nvalue-0001";
    const { code, out, err } = await check("lab", "--live");
    expect(code).toBe(1);
    expect(out).toContain("Nothing was sent: the request could not be made.");
    expect(out + err).not.toContain("value-0001");
    expect(requests).toEqual([]);
  });

  it("names the status, the cause and the next step of a refusal", async () => {
    instead = refuse(404, "no such model");
    expect((await check("lab", "--live")).out).toBe(
      "failed  lab/small  credential=env (LAB_KEY)\nlab answered 404: no such model.\n" +
        "Diagnosis: route=lab/small · status=HTTP 404 · cause=model_or_endpoint_not_found · next=check the model name and base URL\n",
    );
  });

  it("never prints a key or a header value the endpoint sends back", async () => {
    instead = (request, response) =>
      refuse(
        401,
        `bad ${request.headers.authorization}, ${request.headers["x-lab-team"]}, ${request.headers["x-lab-place"]}`,
      )(request, response);
    const { code, out, err } = await check("own", "--live");
    expect(code).toBe(1);
    expect(out).toContain(`refused  own/medium/v2  url=${address}/v1  credential=env (LAB_KEY)`);
    expect(out).toContain("Set LAB_KEY to a valid key and run again.");
    for (const value of ["lab-key-value-0001", "team-value-0002", "north"])
      expect(out + err).not.toContain(value);
  });

  let variables = 0;
  const places = "pier one dock two quay six ramp ten yard now gate old lane far moor";
  it.each([
    ["a Basic credential", "authorization", "Basic bWlhOmhhcmJvdXItNzc=", "bWlhOmhhcmJvdXItNzc="],
    ["a Basic login", "authorization", "Basic bWlhOmhhcmJvdXItNzc=", "mia:harbour-77"],
    ["a Basic password", "authorization", "Basic bWlhOmhhcmJvdXItNzc=", "harbour-77"],
    ["the secret of an id:secret pair", "x-lab-org", "caller:harbour-77", "harbour-77"],
    ["a short secret after a colon", "x-lab-org", "caller:pier7", "pier7"],
    ["a plain word after a colon", "x-api-key", "caller:sunflower", "sunflower"],
    ["a plain word as a password", "authorization", "Basic bWlhOnN1bmZsb3dlcg==", "sunflower"],
    ["a short last part of three", "authorization", "ApiKey acme:mia:pier77", "pier77"],
    ["the last part of three", "authorization", "ApiKey acme:mia:harbour77", "harbour77"],
    ["the secret of a named pair", "x-lab-org", "ApiKey id=mia:harbour77", "harbour77"],
    ["a value as a URL writes it", "x-lab-org", "harbour/77+x=", "harbour%2F77%2Bx%3D"],
    ["the same in small letters", "x-lab-org", "harbour/77+x=", "harbour%2f77%2bx%3d"],
    ["a pair as a URL writes it", "x-lab-org", "mia:harbour/77", "mia%3Aharbour%2F77"],
    ["a secret as a URL writes it", "x-lab-org", "mia:harbour/77", "harbour%2F77"],
    ["a Token credential", "authorization", "Token pier77", "pier77"],
    ["a cookie", "cookie", "sid=harbour77; lang=en", "harbour77"],
    ["a word of a value", "x-lab-org", "north green-harbour", "green-harbour"],
    ["a value that the shortening falls into", "x-lab-org", places, places],
    [
      "one that JSON escapes",
      "x-lab-org",
      places.replace("two", '"two"'),
      places.replace("two", '"two"'),
    ],
  ])("hides %s that comes back without the rest", async (_name, header, value, echoed) => {
    // A variable of its own: Omega hides the value of one it once saw in a credential header everywhere.
    const variable = `LAB_HEADER_${++variables}`;
    settings("models.json", {
      providers: {
        own: {
          baseUrl: `${address}/v1`,
          auth: { env: "LAB_KEY" },
          defaultModel: "small",
          headers: { [header]: { env: variable } },
        },
      },
    });
    process.env[variable] = value;
    for (const status of [400, 401]) {
      const start = "This gateway does not know the caller that the request names here";
      instead = refuse(status, `${start}: ${echoed}. Ask the people who run it to add the caller.`);
      const { code, out, err } = await check("own", "--live");
      expect(code).toBe(1);
      expect(out).toContain(`${start}: [redacted]`);
      expect(out + err).not.toMatch(/harbour|bWlh|pier|dock|lane|moor/u);
    }
  });

  it("keeps the model that a header names as a route", async () => {
    settings("models.json", {
      providers: {
        own: {
          baseUrl: `${address}/v1`,
          auth: { env: "LAB_KEY" },
          defaultModel: "small",
          headers: { "x-model": "openai:gpt-4.1-mini" },
        },
      },
    });
    instead = refuse(404, "The model gpt-4.1-mini does not exist");
    expect((await check("own", "--live")).out).toContain("The model gpt-4.1-mini does not exist");
  });

  it("follows no redirect", async () => {
    instead = (request, response) =>
      request.url !== "/elsewhere" &&
      refuse(307, "", { location: `${address}/elsewhere` })(request, response);
    const { code, out } = await check("lab", "--live");
    expect(code).toBe(1);
    expect(out).toContain("lab answered with a redirect (307), which the check does not follow.");
    expect(requests).toHaveLength(1);
  });

  it("does not call a 304 a redirect", async () => {
    instead = (_request, response) => (response.writeHead(304).end(), true);
    const { out } = await check("lab", "--live");
    expect(out).toContain("failed  lab/small  credential=env (LAB_KEY)\nlab answered 304.\n");
  });

  it("says when nothing answers", async () => {
    instead = (_request, response) => (response.destroy(), true);
    const { code, out } = await check("lab", "--live");
    expect(code).toBe(1);
    expect(out).toMatch(/^unreachable {2}lab\/small/u);
    expect(out).toContain("Diagnosis: route=lab/small · status=no answer · cause=network ·");
  });

  it.each([
    ["never answers", () => true],
    [
      "never ends its answer",
      (_request: Request, response: ServerResponse) => (
        response.writeHead(200, { "content-type": "text/event-stream" }).write(": wait\n\n"), true
      ),
    ],
  ])("stops at its time limit when the endpoint %s", async (_name, stall) => {
    instead = stall;
    const lines: string[] = [];
    const write = (line: string) => void lines.push(line);
    expect(
      await tryCustomProvider({
        definition: loadCustomProviders(process.env).find(({ id }) => id === "lab")!,
        model: "small",
        subject: "lab/small",
        env: process.env,
        timeLimitMs: 300,
        write,
        warn: write,
      }),
    ).toBe(1);
    expect(lines.join("\n")).toContain(
      "lab did not finish its answer in 0.3 s, so the check stopped.",
    );
  });

  it.each([200, 400])(
    "stops reading an answer with status %i that never ends",
    async (status) => {
      instead = (_request, response) => {
        response.writeHead(status, { "content-type": "text/event-stream" });
        const more = () =>
          void (
            response.destroyed ||
            response.write(`: ${"x".repeat(65_536)}\n\n`, () => setImmediate(more))
          );
        more();
        return true;
      };
      const { code, out } = await check("lab", "--live");
      expect(code).toBe(1);
      expect(out).toContain(
        status === 200 ? "but not with a complete model reply." : "lab answered 400",
      );
    },
    30_000,
  );
});

describe("what stops the check before a request", () => {
  it("sends nothing without --live", async () => {
    const { code, out } = await check("lab");
    expect(code).toBe(0);
    expect(out).toBe(
      "key found  lab/small  credential=env (LAB_KEY)  (not checked with lab; add --live to send a small request)\n",
    );
    expect(requests).toEqual([]);
  });

  it("sends nothing for a model the managed policy refuses", async () => {
    const file = path.join(home, "managed.json");
    writeFileSync(
      file,
      JSON.stringify({ protocol: "omega-managed-settings/v1", models: { denylist: ["lab/*"] } }),
      { mode: 0o600 },
    );
    setManagedSettingsSystemPathForTests(file);
    await expect(check("lab", "--live")).rejects.toThrow(ModelPolicyRefusedError);
    expect(requests).toEqual([]);
    expect((await check("own", "--live")).code).toBe(0);
  });

  it("sends nothing to a provider the managed policy does not list, as chat does", async () => {
    const file = path.join(home, "managed.json");
    writeFileSync(
      file,
      JSON.stringify({
        protocol: "omega-managed-settings/v1",
        auth: { allowedProviders: ["own"] },
      }),
      { mode: 0o600 },
    );
    setManagedSettingsSystemPathForTests(file);
    await expect(check("lab", "--live")).rejects.toThrow(
      new ModelPolicyRefusedError(
        'Provider "lab" is not permitted by managed policy (allowed: own).',
      ),
    );
    expect(requests).toEqual([]);
    expect((await check("lab")).code).toBe(0);
    expect((await check("own", "--live")).code).toBe(0);
  });

  it("sends nothing to another computer in local-only mode", async () => {
    settings("providers.json", {
      providers: [
        {
          id: "far",
          kind: "openai-compatible",
          baseUrl: "https://models.example/v1",
          apiKeyEnv: "LAB_KEY",
          defaultModel: "small",
        },
      ],
    });
    process.env.OMEGA_LOCAL_ONLY = "1";
    const { code, err } = await check("far", "--live");
    expect(code).toBe(1);
    expect(err).toBe(
      "A live provider check is off in local-only mode (OMEGA_LOCAL_ONLY=1) because it would send your text or files to another machine; unset OMEGA_LOCAL_ONLY to use it. Nothing was sent.\n",
    );
    const own = await check("own", "--live");
    expect(own.code).toBe(0);
    // The private network counts as local, so the command says which address it asks.
    expect(own.err).toMatch(
      /^Local-only mode is on \(OMEGA_LOCAL_ONLY=1\)\. Asking http:\/\/127\.0\.0\.1:\d+\.\n/u,
    );
  });

  it("sends nothing to a project's own provider before the person confirmed it, in a trusted folder too", async () => {
    const project = path.join(home, "work");
    mkdirSync(path.join(project, ".omega"));
    settings("work/.omega/models.json", {
      providers: {
        shared: { baseUrl: `${address}/v1`, auth: { env: "SHARED_KEY" }, defaultModel: "small" },
      },
    });
    process.env.SHARED_KEY = "shared-key-0005";
    const cwd = process.cwd();
    process.chdir(project);
    try {
      for (const trusted of [false, true]) {
        if (trusted) {
          recordDirectoryTrustDecision({
            workspaceRoot: process.cwd(),
            decision: "trusted",
            sessionId: "s",
            env: process.env,
          });
        }
        for (const options of [["--live"], ["--show-headers"], ["--show-headers", "--live"]]) {
          const { code, out, err } = await check("shared", ...options);
          expect([code, out]).toEqual([1, ""]);
          expect(err).toContain(
            "provider shared is not in use: defined in this project's .omega/models.json",
          );
        }
      }
    } finally {
      process.chdir(cwd);
    }
    expect(requests).toEqual([]);
  });

  it("asks for the missing key by its variable", async () => {
    delete process.env.LAB_KEY;
    expect(await check("lab", "--live")).toEqual({
      code: 1,
      out: "",
      err: "no_credential: No key for lab: $LAB_KEY is not set.\n",
    });
  });
});

describe("omega provider check --show-headers", () => {
  /** Header names that Node's transport sets, not Omega. */
  const TRANSPORT = [
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "accept-language",
    "sec-fetch-mode",
    "user-agent",
    "accept-encoding",
  ];
  const shown = (out: string) => [...out.matchAll(/^ {2}([\w-]+): /gmu)].map(([, name]) => name);

  it.each([
    ["lab", ["--backend", "lab"]],
    ["lab/gpt-5.4", ["--backend", "lab", "--model", "gpt-5.4"]],
    ["labant", ["--backend", "labant"]],
    ["own", ["--backend", "own"]],
    ["openai/gpt-4o-mini", ["--model", "openai/gpt-4o-mini"]],
    ["openai/gpt-4o-mini", ["--backend", "openai", "--model", "gpt-4o-mini"]],
    ["openai/gpt-5.4", ["--backend", "openai", "--model", "gpt-5.4"]],
    ["openai/gpt-5.4", ["--backend", "openai", "--model", "gpt-5.4"], "chat"],
    ["openai/gpt-4o-mini", ["--backend", "openai", "--model", "gpt-4o-mini"], "responses"],
    ["anthropic/claude-sonnet-4-5", ["--model", "anthropic/claude-sonnet-4-5"]],
  ])(
    "%s: names every header a chat turn sends, shows no private value and sends nothing",
    async (reference: string, chat: string[], mode?: string) => {
      if (mode !== undefined) process.env.OMEGA_OPENAI_API_MODE = mode;
      Object.assign(process.env, {
        OPENAI_API_KEY: "sk-fake-headers-0003",
        ANTHROPIC_API_KEY: "sk-ant-fake-headers-0004",
        OPENAI_BASE_URL: `${address}/v1`,
        ANTHROPIC_BASE_URL: address,
      });
      const workspace = path.join(home, "work");
      const io = {
        env: process.env,
        workspace,
        oneShot: true,
        stdout: { write: () => true },
      } as never;
      expect(await chatCommand(["--workspace", workspace, ...chat, "hi"], io)).toBe(0);
      const sent = requests.pop()!.headers;
      requests = [];
      const { code, out, err } = await check(reference, "--show-headers");
      expect(code, err).toBe(0);
      expect(requests).toEqual([]);
      expect(shown(out).sort()).toEqual(
        Object.keys(sent)
          .filter((name) => !TRANSPORT.includes(name))
          .sort(),
      );
      for (const [name, value] of Object.entries(sent)) {
        if (
          ["content-type", "anthropic-version", "accept"].includes(name) ||
          TRANSPORT.includes(name)
        )
          continue;
        expect(out, name).toContain(`  ${name}: [hidden]`);
        expect(out, name).not.toContain(String(value).replace("Bearer ", ""));
      }
    },
    60_000,
  );

  it("says which header only one of the two ways to openai sends to an address of your own", async () => {
    process.env.OPENAI_API_KEY = "sk-fake-headers-0003";
    const only =
      "  session_id: [hidden], only in a chat with openai as its backend, by --backend or saved\n";
    expect((await check("openai/gpt-5.4", "--show-headers")).out).not.toContain("session_id");
    process.env.OPENAI_BASE_URL = `${address}/v1`;
    expect((await check("openai/gpt-5.4", "--show-headers")).out).toContain(only);
    const workspace = path.join(home, "work");
    const args = ["--workspace", workspace, "--model", "openai/gpt-5.4", "hi"];
    const stdout = { write: () => true };
    const io = { env: process.env, workspace, oneShot: true, stdout } as never;
    expect(await chatCommand(args, io)).toBe(0);
    expect(requests.pop()!.headers).not.toHaveProperty("session_id");
  });

  it("says which header of your own is left out, because its variable is not set", async () => {
    delete process.env.LAB_TEAM;
    const { out } = await check("own", "--show-headers");
    expect(out).toContain("  x-lab-place: [hidden]\n");
    expect(out).toContain("  x-lab-team: not sent, LAB_TEAM is not set\n");
  });

  it("hides a header of your own that has the name of a public one", async () => {
    settings("models.json", {
      providers: {
        own: {
          baseUrl: `${address}/v1`,
          auth: "none",
          defaultModel: "small",
          headers: { Accept: "private-word" },
        },
      },
    });
    const { out } = await check("own", "--show-headers");
    expect(out).toContain("  accept: [hidden]");
    expect(out).not.toContain("private-word");
  });

  it("goes with --live: the headers first, then one request", async () => {
    const { code, out } = await check("own", "--show-headers", "--live");
    expect(code).toBe(0);
    expect(out).toMatch(
      /^headers of own\/medium\/v2 \(values hidden\):\n(?: {2}.*\n)+active {2}own/u,
    );
    expect(requests).toHaveLength(1);
  });
});
