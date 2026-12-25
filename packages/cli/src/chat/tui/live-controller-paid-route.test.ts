/**
 * A subscription at its limit: the card says the chat stays on the paid route, it does, and the command the card names
 * puts it back. Real sign-in store, provider classes and model switch; only the vendors' answers are scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTypedModelTarget } from "./model-query.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiModelOption,
  TuiStatus,
} from "./types.js";

const PLAN_MODEL = "gpt-6-luna";
let home: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  controller = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (home !== undefined)
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  home = undefined;
});

const sse = (events: readonly unknown[]): Response =>
  new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );

/** How the subscription answers a message of the person: at its limit, silent, cut after a part, or whole. */
/** `limit` is a plan that is used up, `brief` a limit that the provider says is over in a second. */
type PlanAnswer = "limit" | "brief" | "silent" | "cut" | "whole";

/** `answers`: what the subscription does with each request in turn, before `renewPlan` and its limit count. */
/** A part of an answer, and then the connection is lost. */
const cut = (): Response => {
  const part = {
    type: "response.output_text.delta",
    item_id: "m1",
    output_index: 0,
    content_index: 0,
    delta: "a part",
  };
  const parts = [new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`)];
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      const next = parts.shift();
      if (next !== undefined) stream.enqueue(next);
      else
        stream.error(
          Object.assign(new TypeError("terminated"), {
            cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
          }),
        );
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

async function planChat({
  named = ["--backend", "openai", "--model", PLAN_MODEL],
  answers = [],
  decision = "once",
  retries = ["--max-retries", "2"],
}: {
  readonly named?: readonly string[];
  readonly answers?: readonly PlanAnswer[];
  readonly decision?: "once" | "deny";
  readonly retries?: readonly string[];
} = {}) {
  const script = [...answers];
  home = await mkdtemp(path.join(tmpdir(), "omega-paid-route-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: home,
    CODEX_HOME: path.join(home, "codex-empty"),
    OMEGA_TELEMETRY: "0",
    OPENROUTER_API_KEY: "fixture-paid-key",
  };
  const store = new OmegaConnectStore({ dir: home, env });
  await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "openai");
  await store.setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret("fixture-plan-token", "openai-oauth"),
    source: "login",
    meta: { chatgptAccountId: "acct_fixture" },
  });
  let planSpent = true;
  /** The hosts of the person's own messages, in order (a side call has no tools or no such text). */
  const asked: string[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method !== "POST") return new Response("{}", { status: 404 });
    const mine = /message (?:one|two|three)/u.test(String(init.body));
    if (url.hostname === "chatgpt.com") {
      if (mine) asked.push("plan");
      const answer = (mine ? script.shift() : undefined) ?? (planSpent ? "limit" : "whole");
      if (answer === "silent")
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error), {
            once: true,
          });
        });
      if (answer === "cut") return cut();
      if (answer === "limit" || answer === "brief")
        return new Response(
          JSON.stringify({
            error: {
              type: "usage_limit_reached",
              message: "The usage limit has been reached",
              ...(answer === "brief" ? { resets_in_seconds: 1 } : {}),
            },
          }),
          {
            status: 429,
            headers: { "content-type": "application/json" },
          },
        );
      const output = [
        {
          type: "message",
          id: "m1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "plan answer", annotations: [] }],
        },
      ];
      const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
      return sse([
        {
          type: "response.output_text.delta",
          item_id: "m1",
          output_index: 0,
          content_index: 0,
          delta: "plan answer",
        },
        {
          type: "response.completed",
          response: { id: "r1", object: "response", status: "completed", output, usage },
        },
      ]);
    }
    if (url.hostname !== "openrouter.ai") return new Response("{}", { status: 404 });
    if (mine) asked.push("paid");
    return sse([
      {
        id: "c1",
        choices: [
          { index: 0, delta: { role: "assistant", content: "paid answer" }, finish_reason: null },
        ],
      },
      {
        id: "c1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ]);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);

  const cards: TuiApprovalRequest[] = [];
  let shown = "";
  const messages: string[] = [];
  const statuses: TuiStatus[] = [];
  let options: readonly TuiModelOption[] = [];
  const live = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: home, env, fetch: fetchStub },
    args: [...named, "--no-society-auto", ...retries],
    workspaceRoot: home,
  });
  controller = live;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStreamDelta: (text) => {
      shown += text;
    },
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status as TuiStatus),
    onApproval: (request) => {
      cards.push(request);
      live.resolveApproval(request.id, decision);
    },
    onModelOptions: (next) => {
      options = next;
    },
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  const send = async (text: string): Promise<readonly string[]> => {
    const [from, since] = [statuses.length, asked.length];
    live.submit(text);
    await vi.waitFor(
      () => expect(statuses.slice(from).some((status) => status.settledTurn === true)).toBe(true),
      {
        timeout: 30_000,
      },
    );
    return asked.slice(since);
  };
  return {
    live,
    cards,
    messages,
    shown: () => shown + messages.join("\n"),
    send,
    options: () => options,
    renewPlan: () => {
      planSpent = false;
    },
  };
}

describe("a chat that moves from a subscription at its limit to a paid route", () => {
  it.each([
    [["--backend", "openai", "--model", PLAN_MODEL]],
    [["--model", `openai/codex/${PLAN_MODEL}`]],
  ])("says it stays there, stays there, and goes back with the command it names: %j", async (named) => {
    const chat = await planChat({ named });
    expect((await chat.send("message one")).at(-1)).toBe("paid");
    expect(chat.cards).toHaveLength(1);
    const card = chat.cards[0]!;
    expect(card.kind).toBe("paid-route");
    expect(card.detail).toContain("this message and every later one in this chat go to OpenRouter");
    const command = /until you type (\/model \S+ \S+) to go back to the subscription/u.exec(
      card.detail ?? "",
    )?.[1];
    expect(command).toBe(`/model openai ${PLAN_MODEL}`);
    const receipt = chat.messages.find((text) => text.startsWith("⇄ failover"));
    expect(receipt).toContain(`every later message also goes to OpenRouter`);
    expect(receipt).toContain(command!);

      // The card's promise: with the plan usable again, the next message still goes to the paid route, and asks nothing.
      chat.renewPlan();
      expect(await chat.send("message two")).toEqual(["paid"]);
      expect(chat.cards).toHaveLength(1);

      // The command as the composer reads it, and the switch it makes.
      const target = resolveTypedModelTarget(
        command!.slice("/model ".length),
        chat.options(),
        undefined,
        "openrouter",
      );
      expect(target).toEqual({ kind: "switch", vendor: "openai", modelId: PLAN_MODEL });
      if (target.kind !== "switch") return;
      expect(await chat.live.switchModel!(target.vendor, target.modelId)).toMatchObject({
        ok: true,
      });
      expect(await chat.send("message three")).toEqual(["plan"]);
      expect(chat.cards).toHaveLength(1);
    },
    90_000,
  );
});

describe("a subscription that was limited once and then breaks off", () => {
  it.each<[readonly PlanAnswer[], readonly string[], readonly string[]]>([
    [["brief", "silent"], [], ["plan", "plan", "plan"]],
    [
      ["brief", "silent"],
      ["--max-retries", "3"],
      ["plan", "plan", "plan"],
    ],
  ])(
    "%j %j: it is asked again, and nobody is asked to pay",
    async (answers, retries, vendors) => {
      vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "150");
      const chat = await planChat({ answers: [...answers, "whole"], decision: "deny", retries });
      expect(await chat.send("message one")).toEqual(vendors);
      expect(chat.shown()).toContain("plan answer");
      expect(chat.cards).toEqual([]);
    },
    90_000,
  );

  it("keeps the part of an answer that is cut: the ChatGPT route lets nobody send it again", async () => {
    const chat = await planChat({ answers: ["brief", "cut", "whole"], retries: [] });
    expect(await chat.send("message one")).toEqual(["plan", "plan"]);
    expect(chat.shown()).toContain("a part");
    expect(chat.cards).toEqual([]);
  }, 90_000);
});

describe("a subscription that is used up", () => {
  it.each<["once" | "deny", readonly string[]]>([
    ["deny", ["plan"]],
    ["once", ["plan", "paid"]],
  ])("is asked once, and only a yes to the one card is paid: %s", async (decision, vendors) => {
    const chat = await planChat({ answers: ["limit"], decision, retries: [] });
    expect(await chat.send("message one")).toEqual(vendors);
    expect(chat.cards).toHaveLength(1);
  }, 90_000);
});
