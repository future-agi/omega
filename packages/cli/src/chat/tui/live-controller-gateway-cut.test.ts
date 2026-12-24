/**
 * An answer of the Future AGI gateway that was cut or went silent in the full screen. When it was cut after a part of it
 * had come, it is asked for once: the gateway may already have charged for the part. When it was cut before, or went
 * silent, it is asked for once more. Requests are counted where they would leave the machine. The process is hardened as `omega` hardens itself,
 * because the runtime's own retry read errors differently there.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hardenIntrinsics, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

const GATEWAY_HOST = "gateway.futureagi.com";
const PART = "Part of an answer";
const WHOLE = "All of it.";
/** How long an answer may be silent here. */
const SILENCE_MS = "1500";
type Begun =
  "after start" | "as thinking began" | "while thinking" | "in a tool call" | "after text";
type Reply = 429 | 503 | "reset" | `cut ${Begun}` | `silent ${Begun}` | "no answer" | "whole";

interface Route {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The token of `omega login`, when signed in. */
  readonly login?: string;
}
const key = (...parts: string[]): string => parts.join("-");
const GATEWAY: Route = {
  args: ["--backend", "gateway"],
  env: { AGENTCC_API_KEY: key("sk", "agentcc", "stand", "in") },
};
const OWN_SERVER: Route = {
  args: ["--backend", "gateway", "--model", "own-model"],
  env: {
    OMEGA_MODEL_BASE_URL: "https://models.example/v1",
    OMEGA_MODEL_API_KEY: key("stand", "in"),
  },
};
const SIGNED_IN: Route = { args: GATEWAY.args, env: {}, login: key("login", "stand", "in") };
/** Without `--backend` a login goes first, also when a server of your own is set. */
const SIGNED_IN_WITH_OWN_SERVER: Route = { ...SIGNED_IN, args: [], env: OWN_SERVER.env };
const OPENAI: Route = {
  args: ["--backend", "openai", "--model", "gpt-4o"],
  env: { OPENAI_API_KEY: key("stand", "in") },
};
const VENDOR_THROUGH_GATEWAY: Route = { args: OPENAI.args, env: GATEWAY.env };

/** The gateway, asked with the Responses API. */
const GATEWAY_RESPONSES: Route = {
  args: GATEWAY.args,
  env: { ...GATEWAY.env, OMEGA_OPENAI_API_MODE: "responses" },
};

/** Where an answer broke off. */
const begunOf = (reply: Reply): string => String(reply).replace(/^(?:cut|silent) /u, "");

/** The events of one answer, as the Responses API or as Chat Completions sends them. */
function events(url: string, reply: Reply): string[] {
  const text = reply === "whole" ? WHOLE : PART;
  if (url.endsWith("/responses")) {
    const response = { id: "r", object: "response", model: "m", status: "in_progress", output: [] };
    const content = [{ type: "output_text", text, annotations: [] }];
    const item = { id: "i", type: "message", role: "assistant", status: "completed", content };
    const usage = { input_tokens: 5, output_tokens: 5, total_tokens: 10 };
    const thinks = {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "rs", type: "reasoning", summary: [] },
    };
    const thought = {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs",
      output_index: 0,
      summary_index: 0,
      delta: PART,
    };
    const calls = {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "fc", type: "function_call", call_id: "c", name: "read_file", arguments: "" },
    };
    const before: Partial<Record<string, { type: string }[]>> = {
      "as thinking began": [thinks],
      "while thinking": [thinks, thought],
      "in a tool call": [calls],
    };
    return [
      { type: "response.created", response },
      ...(before[begunOf(reply)] ?? []),
      { type: "response.output_text.delta", item_id: "i", output_index: 0, delta: text },
      {
        type: "response.completed",
        response: { ...response, status: "completed", output: [item], usage },
      },
    ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  const chunk = (delta: object, finish: string | null = null): string =>
    `data: ${JSON.stringify({
      id: "c",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const call = { index: 0, id: "c", type: "function", function: { name: "read_file" } };
  return [
    chunk({ role: "assistant", content: "" }),
    ...(begunOf(reply) === "while thinking" ? [chunk({ reasoning_content: PART })] : []),
    ...(begunOf(reply) === "in a tool call" ? [chunk({ tool_calls: [call] })] : []),
    chunk({ content: text }),
    `${chunk({}, "stop")}data: [DONE]\n\n`,
  ];
}

function respond(url: string, reply: Reply, dispatched: string | undefined): Response {
  const socketError = (message: string, code: string) =>
    new TypeError(message, { cause: Object.assign(new Error("socket"), { code }) });
  if (reply === "reset") throw socketError("fetch failed", "ECONNRESET");
  const evidence = dispatched === undefined ? {} : { "x-agentcc-dispatched": dispatched };
  if (typeof reply === "number")
    return Response.json({ error: { message: "refused" } }, { status: reply, headers: evidence });
  const all = events(url, reply);
  const thought = url.endsWith("/responses") ? 3 : 2;
  const upTo: Partial<Record<string, number>> = {
    "no answer": 0,
    "after start": 1,
    "while thinking": thought,
    whole: all.length,
  };
  const pending = all.slice(0, upTo[begunOf(reply)] ?? 2);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = pending.shift();
      if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
      else if (reply === "whole") controller.close();
      else if (!reply.startsWith("cut")) return new Promise<void>(() => {});
      else controller.error(socketError("terminated", "UND_ERR_SOCKET"));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", ...evidence } });
}

let root: string | undefined;
let controller: ChatTuiController | undefined;
beforeAll(() => void hardenIntrinsics());
afterEach(async () => {
  if (controller?.shutdown !== undefined) await controller.shutdown();
  else controller?.stop();
  controller = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (root !== undefined)
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  root = undefined;
}, 60_000);

/** One message in the full screen: the requests it took, and what the screen kept. */
async function ask(
  route: Route,
  replies: readonly Reply[],
  dispatched?: string,
  given: Partial<Route> = {},
) {
  root = mkdtempSync(path.join(os.tmpdir(), "omega-gateway-cut-"));
  const workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  if (route.login !== undefined) {
    const login = { version: 1, accessToken: route.login, gatewayUrl: `https://${GATEWAY_HOST}` };
    writeFileSync(path.join(home, "auth.json"), JSON.stringify(login), { mode: 0o600 });
  }
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", SILENCE_MS);
  vi.stubEnv("OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS", SILENCE_MS);
  const sent: string[] = [];
  const fetchStub = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = target instanceof Request ? target.url : String(target);
    if (typeof init?.body !== "string" || !/\/(?:responses|chat\/completions)$/u.test(url))
      return Response.json({ object: "list", data: [{ id: "openai/gpt-4o", object: "model" }] });
    sent.push(new URL(url).host);
    return respond(url, replies[sent.length - 1] ?? "whole", dispatched);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const shown: string[] = [];
  let live = "";
  let busy = false;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      const effect = message.liveStream ?? (message.role === "assistant" ? "discard" : "keep");
      if (effect === "fold" && live.trim().length > 0) shown.push(live);
      if (effect !== "keep") live = "";
      shown.push(message.text);
    },
    onStreamDelta: (text) => {
      live += text;
    },
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      if (status.busy !== undefined) busy = status.busy;
    },
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    ...route.env,
    ...given.env,
  } as NodeJS.ProcessEnv;
  controller = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace, fetch: fetchStub, env },
    args: [...route.args, "--no-society-auto", "--lean", ...(given.args ?? [])],
    workspaceRoot: workspace,
  });
  await controller.start(handlers);
  controller.submit("hello");
  await vi.waitFor(() => expect(busy).toBe(true), { timeout: 20_000 });
  await vi.waitFor(() => expect(busy).toBe(false), { timeout: 60_000 });
  return { requests: sent.length, hosts: [...new Set(sent)], out: shown.join("\n") };
}

describe("full screen, a cut answer", { timeout: 90_000 }, () => {
  for (const [name, route] of [
    ["the gateway", GATEWAY],
    ["the gateway with the Responses API", GATEWAY_RESPONSES],
  ] as const) {
    for (const dispatched of ["true", "false", undefined]) {
      const said = `dispatched ${dispatched ?? "not said"}`;
      it(`${name}, cut after start, ${said}: asked once more`, async () => {
        const { requests, hosts, out } = await ask(route, ["cut after start", "whole"], dispatched);
        expect({ requests, hosts }).toEqual({ requests: 2, hosts: [GATEWAY_HOST] });
        expect(out).toContain(WHOLE);
      });
      it(`${name}, cut after text, ${said}: asked for once`, async () => {
        const { requests, hosts, out } = await ask(route, ["cut after text", "whole"], dispatched);
        expect({ requests, hosts }).toEqual({ requests: 1, hosts: [GATEWAY_HOST] });
        expect(out).toContain("the connection dropped before the answer was complete");
        expect(out).not.toContain(WHOLE);
        expect(out).toContain(PART);
      });
    }

    it(`${name}, cut in a tool call: asked for once`, async () => {
      const { requests, out } = await ask(route, ["cut in a tool call", "whole"]);
      expect(requests).toBe(1);
      expect(out).toContain("the connection dropped before the answer was complete");
    });

    // The gateway's own retry does this one, and nothing is added to it.
    it(`${name}, cut while thinking: asked once more`, async () => {
      const { requests, out } = await ask(route, ["cut while thinking", "whole"]);
      expect(requests).toBe(2);
      expect(out).toContain(WHOLE);
      const again = await ask(route, ["cut while thinking", "cut while thinking", "whole"]);
      expect(again.requests).toBe(2);
    });

    it.each([
      [["cut after start", 503, "whole"], 3],
      [["cut after start", "cut after start", "whole"], 2],
      [["cut after start", "cut after text", "whole"], 2],
    ] as const)(`${name}, %j: %i requests`, async (replies, count) => {
      const { requests } = await ask(route, replies);
      expect(requests).toBe(count);
    });

    it.each([
      ["--max-retries 0", { args: ["--max-retries", "0"] }, 1],
      ["--max-retries 1", { args: ["--max-retries", "1"] }, 2],
      ["OMEGA_MODEL_RETRY=off", { env: { OMEGA_MODEL_RETRY: "off" } }, 1],
    ] as const)(`${name} with %s`, async (_name, given, count) => {
      const { requests } = await ask(route, ["cut after start", 503, "whole"], undefined, given);
      expect(requests).toBe(count);
    });
  }

  it("the gateway, cut when thinking had begun and no thought had come: asked once more", async () => {
    const { requests, out } = await ask(GATEWAY_RESPONSES, ["cut as thinking began", "whole"]);
    expect(requests).toBe(2);
    expect(out).toContain(WHOLE);
  });

  for (const reply of ["cut after start", "cut after text"] as const) {
    it(`a vendor's model through the gateway, ${reply}: asked for once`, async () => {
      const { requests, hosts } = await ask(VENDOR_THROUGH_GATEWAY, [reply, "whole"], "true");
      expect({ requests, hosts }).toEqual({ requests: 1, hosts: [GATEWAY_HOST] });
    });
    it.each([
      ["OpenAI", OPENAI, "api.openai.com"],
      ["a server of your own", OWN_SERVER, "models.example"],
    ] as const)(`%s, ${reply}: asked for again`, async (_name, route, host) => {
      const { requests, hosts, out } = await ask(route, [reply, "whole"]);
      expect({ requests, hosts }).toEqual({ requests: 2, hosts: [host] });
      expect(out).toContain(WHOLE);
    });
  }
});

describe("full screen, an answer that goes silent", { timeout: 90_000 }, () => {
  for (const [name, route] of [
    ["the gateway", GATEWAY],
    ["the gateway with the Responses API", GATEWAY_RESPONSES],
  ] as const) {
    for (const dispatched of ["true", "false", undefined]) {
      const said = `dispatched ${dispatched ?? "not said"}`;
      it(`${name}, silent after start, ${said}: asked once more`, async () => {
        const { requests, hosts, out } = await ask(
          route,
          ["silent after start", "whole"],
          dispatched,
        );
        expect({ requests, hosts }).toEqual({ requests: 2, hosts: [GATEWAY_HOST] });
        expect(out).toContain(WHOLE);
      });
      it(`${name}, silent after text, ${said}: asked once more`, async () => {
        const { requests, hosts, out } = await ask(
          route,
          ["silent after text", "whole"],
          dispatched,
        );
        expect({ requests, hosts }).toEqual({ requests: 2, hosts: [GATEWAY_HOST] });
        expect(out).toContain(WHOLE);
        expect(out).not.toContain(PART);
      });
    }

    it(`${name}, silent after text twice: the part stays and the message says so`, async () => {
      const { requests, out } = await ask(route, ["silent after text", "silent after text"]);
      expect(requests).toBe(2);
      expect(out).toContain("the model stream stalled before finishing");
      expect(out).toContain(PART);
    });

    it.each([
      [["silent while thinking", "whole"], 2],
      [["silent in a tool call", "whole"], 2],
      [["silent after text", "cut after text", "whole"], 2],
      [["silent after start", "silent after start", "whole"], 2],
      [["silent after start", "silent after text", "whole"], 2],
      [[503, "silent after start", "whole"], 3],
      [[503, "silent after text", "whole"], 3],
    ] as const)(`${name}, %j: %i requests`, async (replies, count) => {
      const { requests } = await ask(route, replies);
      expect(requests).toBe(count);
    });

    it.each([
      ["--max-retries 0", { args: ["--max-retries", "0"] }, 1],
      ["--max-retries 1", { args: ["--max-retries", "1"] }, 2],
      ["OMEGA_MODEL_RETRY=off", { env: { OMEGA_MODEL_RETRY: "off" } }, 1],
    ] as const)(`${name} with %s`, async (_name, given, count) => {
      for (const silent of ["silent after start", "silent after text"] as const) {
        const { requests } = await ask(route, [silent, 503, "whole"], undefined, given);
        expect([silent, requests]).toEqual([silent, count]);
      }
    });

    // A number never gives fewer tries than none, as long as it allows them.
    it.each([
      [[], 3],
      [["--max-retries", "1"], 2],
      [["--max-retries", "2"], 3],
      [["--max-retries", "3"], 3],
    ] as const)(
      `${name}, silent, then cut before an answer, %j: %i requests`,
      async (args, count) => {
        for (const silent of ["no answer", "silent after start"] as const) {
          const replies = [silent, "cut after start", "whole"] as const;
          const { requests, out } = await ask(route, replies, undefined, { args });
          expect([silent, requests]).toEqual([silent, count]);
          expect(out.includes(WHOLE)).toBe(count === 3);
        }
      },
    );
  }

  for (const reply of ["silent after start", "silent after text"] as const) {
    it(`a vendor's model through the gateway, ${reply}: asked for once`, async () => {
      const { requests, hosts } = await ask(VENDOR_THROUGH_GATEWAY, [reply, "whole"], "true");
      expect({ requests, hosts }).toEqual({ requests: 1, hosts: [GATEWAY_HOST] });
    });
    it.each([
      ["OpenAI", OPENAI, "api.openai.com"],
      ["a server of your own", OWN_SERVER, "models.example"],
    ] as const)(`%s, ${reply}: asked for again`, async (_name, route, host) => {
      const { requests, hosts, out } = await ask(route, [reply, "whole"]);
      expect({ requests, hosts }).toEqual({ requests: 2, hosts: [host] });
      expect(out).toContain(WHOLE);
    });
  }

  it("the gateway, no byte of an answer: asked for again", async () => {
    const { requests, hosts, out } = await ask(GATEWAY, ["no answer", "whole"]);
    expect({ requests, hosts }).toEqual({ requests: 2, hosts: [GATEWAY_HOST] });
    expect(out).toContain(WHOLE);
  });
});

describe("full screen, signed in to the gateway", { timeout: 90_000 }, () => {
  for (const [reply, count] of [
    ["cut after text", 1],
    ["silent after text", 2],
  ] as const)
    it.each([
      ["and nothing else", SIGNED_IN],
      ["with a server of your own set", SIGNED_IN_WITH_OWN_SERVER],
    ] as const)(`%s, ${reply}: ${count} requests`, async (_name, route) => {
      const { requests, hosts } = await ask(route, [reply, "whole"]);
      expect({ requests, hosts }).toEqual({ requests: count, hosts: [GATEWAY_HOST] });
    });
});

describe("full screen, the gateway fails before an answer", { timeout: 90_000 }, () => {
  it.each([429, 503, "reset"] as const)("%s: sent again", async (reply) => {
    const { requests, hosts, out } = await ask(GATEWAY, [reply, reply, "whole"]);
    expect({ requests, hosts }).toEqual({ requests: 3, hosts: [GATEWAY_HOST] });
    expect(out).toContain(WHOLE);
  });
});
