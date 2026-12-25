/**
 * A fold whose fork, or whose request to the fast model, fails on the Future AGI gateway, in `omega chat` with the
 * gateway's own provider: which requests follow it, and that the chat goes on. The stand-in gateway counts them where they would leave the machine.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { COMPACT_FORK_HEADER } from "./compaction-fork.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { collector, settledCount, systemText } from "./tui/settle-fixture.test-helper.js";
import type { ChatTuiController } from "./tui/types.js";

const SUMMARY = "The user is building Lantern, which ships Friday. The demo needs a dark theme.";
const FAILED = "auto-compaction failed";
const FAST = "openai/gpt-4o";
const KEY = ["sk", "agentcc", "stand", "in"].join("-");
/** An answer to a summary request: a status, a cut stream, a refused connection, or the summary. */
type Answer = number | "cut" | "refused" | "summary";
interface WireMessage {
  readonly role: string;
  readonly content?: string | readonly { readonly text?: string }[];
}

let root: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  if (controller?.shutdown !== undefined) await controller.shutdown();
  else controller?.stop();
  controller = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (root !== undefined)
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  root = undefined;
});

const textOf = (message: WireMessage | undefined): string =>
  typeof message?.content === "string"
    ? message.content
    : (message?.content ?? []).map((part) => part.text ?? "").join("\n");

/** An address on which nothing listens. */
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1/chat/completions`;
}

/** Streams `content`, or cuts the connection after its first words. */
function streamed(
  content: string,
  inputTokens: number,
  headers: Record<string, string>,
  cut = false,
): Response {
  const event = (body: object): string =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...body })}\n\n`;
  const usage = {
    prompt_tokens: inputTokens,
    completion_tokens: 5,
    total_tokens: inputTokens + 5,
    prompt_tokens_details: { cached_tokens: 800 },
  };
  const parts = [
    event({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] }),
    `${event({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}${event({ choices: [], usage })}data: [DONE]\n\n`,
  ];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = cut && parts.length === 1 ? undefined : parts.shift();
      if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
      else if (!cut) controller.close();
      else
        controller.error(
          new TypeError("terminated", {
            cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
          }),
        );
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

/**
 * The stand-in gateway and a home for a chat with it. From the third message on the chat's window is nearly full.
 * `answers` go to the summary requests in turn, the last one to all others. `sent` holds the requests in order (`turn`,
 * `fork`, `helper`, or `fast` for a summary request to the fast model, which is set with `fast`).
 */
async function standIn(answers: readonly Answer[], dispatched?: string, fast = false) {
  root = mkdtempSync(path.join(tmpdir(), "omega-fork-gateway-"));
  const workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  if (fast)
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ compaction: { fastModel: FAST } }),
    );
  resetModelRegistryCache();
  vi.stubEnv("OMEGA_HOME", home);
  const headers: Record<string, string> =
    dispatched === undefined ? {} : { "x-agentcc-dispatched": dispatched };
  const refusing = await closedPort();
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  let summaries = 0;
  const turns: string[][] = [];
  const gateway = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = target instanceof Request ? target.url : String(target);
    if (typeof init?.body !== "string" || !url.endsWith("/chat/completions"))
      return Response.json({
        object: "list",
        data: [{ id: "openai/gpt-4o-mini", object: "model" }],
      });
    const body = JSON.parse(init.body) as {
      model: string;
      messages: WireMessage[];
      tools?: unknown[];
    };
    const fork = textOf(body.messages.at(-1)).startsWith(COMPACT_FORK_HEADER);
    const helper =
      !fork && body.messages.some((m) => textOf(m).includes("Summarize the conversation so far"));
    if (fork || helper) {
      sent.push(body.model === FAST ? "fast" : fork ? "fork" : "helper");
      const answer = answers[Math.min(summaries++, answers.length - 1)]!;
      if (answer === "refused") return await realFetch(refusing, init);
      if (typeof answer === "number")
        return Response.json(
          { error: { message: "upstream failed" } },
          { status: answer, headers: { ...headers, "retry-after-ms": "1" } },
        );
      return streamed(SUMMARY, 40, headers, answer === "cut");
    }
    if ((body.tools?.length ?? 0) === 0) return streamed("ok", 1, headers);
    sent.push("turn");
    turns.push(body.messages.map(textOf));
    const user = textOf(body.messages.filter((m) => m.role === "user").at(-1)).slice(0, 12);
    // 58,000 of 64,000 tokens from the third message on, until a summary has taken the place of the older turns.
    const full = Number(/^message (\d)/u.exec(user)?.[1] ?? 0) >= 3;
    const folded = body.messages.some((m) => textOf(m).startsWith("[Earlier conversation summary"));
    return streamed(`ok: ${user}`, full && !folded ? 58_000 : 32, headers);
  }) as typeof fetch;
  vi.stubGlobal("fetch", gateway);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    AGENTCC_API_KEY: KEY,
    OMEGA_MODEL_CONTEXT_WINDOW: "64000",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
  } as NodeJS.ProcessEnv;
  return { workspace, gateway, env, sent, turns };
}

const ROUTE = ["--backend", "gateway", "--model", "openai/gpt-4o-mini"];
const MESSAGES = [
  `message 1 ${"onyx ".repeat(256)}`,
  ...[2, 3, 4, 5, 6].map((n) => `message ${n}`),
];

/** A chat of six messages: the requests in order, what it wrote, and the last turn's messages. */
async function chat(answers: readonly Answer[], dispatched?: string, fast = false) {
  const { workspace, gateway, env, sent, turns } = await standIn(answers, dispatched, fast);
  const written: string[] = [];
  const code = await chatCommand(["--no-tui", "--json", "--session", "fork-gateway", ...ROUTE], {
    stdout: { write: (text: string) => written.push(text) > 0 },
    isTty: false,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    fetch: gateway,
    env,
    stdin: (async function* () {
      yield* [...MESSAGES, "/exit"];
    })(),
  });
  const out = written.join("");
  // Whatever became of the fold, every message got its answer.
  for (const n of [1, 2, 3, 4, 5, 6]) expect(out).toContain(`ok: message ${n}`);
  return {
    code,
    out,
    failures: out.split(FAILED).length - 1,
    sent: sent.join(" "),
    lastTurn: turns.at(-1)!,
  };
}

describe("a fold's fork that fails on the gateway", { timeout: 60_000 }, () => {
  it.each([
    [500, "true"],
    [500, undefined],
    ["cut", "true"],
    ["cut", undefined],
  ] as const)(
    "%s, dispatched %s: no summary request follows; the next turn has the whole chat and folds then",
    async (answer, dispatched) => {
      const { code, sent, failures, lastTurn } = await chat([answer, "summary"], dispatched);
      expect(sent).toBe("turn turn turn fork turn helper turn turn");
      expect({ code, failures }).toEqual({ code: 0, failures: 1 });
      expect(lastTurn.some((text) => text.startsWith("[Earlier conversation summary"))).toBe(true);
    },
  );

  it("a rate limit: the next turn's fold waits for it, as any other request does", async () => {
    const { sent, failures } = await chat([429, 429, "summary"]);
    expect(sent).toBe("turn turn turn fork turn helper helper turn turn");
    expect(failures).toBe(1);
  });

  it("a gateway that fails every summary: one fork, one summary request, and nothing of the chat is lost", async () => {
    const { code, sent, failures, lastTurn } = await chat([500], "true");
    expect(sent).toBe("turn turn turn fork turn helper turn turn");
    expect({ code, failures }).toEqual({ code: 0, failures: 2 });
    for (const n of [1, 2, 3, 4, 5, 6])
      expect(lastTurn.some((text) => text.includes(`message ${n}`))).toBe(true);
  });

  it("a fast model is not named in line mode, where the active model writes every summary", async () => {
    const { sent, out } = await chat([500, "summary"], "true", true);
    expect(sent).toBe("turn turn turn fork turn helper turn turn");
    expect(out).not.toContain("Fast model");
  });

  it("dispatched false: nothing was sent to the model, so the summary request follows at once", async () => {
    const { sent, failures } = await chat([400, "summary"], "false");
    expect(sent).toBe("turn turn turn fork helper turn turn turn");
    expect(failures).toBe(0);
  });

  it("a refused connection: the fork is sent again, and the summary request follows at once", async () => {
    // One call is sent four times at most when nothing listens; the fifth summary request is the helper's.
    const { sent, failures } = await chat(["refused", "refused", "refused", "refused", "summary"]);
    expect(sent).toBe("turn turn turn fork fork fork fork helper turn turn turn");
    expect(failures).toBe(0);
  });
});

/** A full-screen chat of the first `count` messages. */
async function screen(
  count: number,
  answers: readonly Answer[],
  dispatched?: string,
  fast = false,
) {
  const { workspace, gateway, env, sent, turns } = await standIn(answers, dispatched, fast);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  controller = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace, fetch: gateway, env },
    args: [...ROUTE, "--no-society-auto"],
    workspaceRoot: workspace,
  });
  const { handlers, messages, status } = collector();
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  for (const message of MESSAGES.slice(0, count)) {
    const before = settledCount(status);
    controller.submit(message);
    await vi.waitFor(() => expect(settledCount(status)).toBeGreaterThan(before), {
      timeout: 20_000,
    });
  }
  const text = () => systemText(messages);
  /** Types /compact and waits for what it says. */
  const compact = async (says: string) => {
    controller!.dispatchSlash!("/compact --keep 0");
    await vi.waitFor(() => expect(text()).toContain(says), { timeout: 20_000 });
  };
  return { sent, turns, text, compact };
}

describe("the same in the full screen", { timeout: 90_000 }, () => {
  it.each([
    [500, "true"],
    ["cut", undefined],
  ] as const)(
    "%s, dispatched %s: the next turn folds with a summary request",
    async (answer, dispatched) => {
      const { sent, text } = await screen(4, [answer, "summary"], dispatched);
      expect(sent.join(" ")).toBe("turn turn turn fork turn helper");
      expect(text().split(FAILED).length - 1).toBe(1);
      expect(text()).toMatch(/\/compact: folded \d+ earlier turns? into a summary/);
    },
  );
});

describe("a fast model that fails on the gateway", { timeout: 90_000 }, () => {
  it.each([
    [500, "true"],
    [500, undefined],
    ["cut", "true"],
    ["cut", undefined],
  ] as const)(
    "%s, dispatched %s: no second request follows; the next turn folds with the active model",
    async (answer, dispatched) => {
      const { sent, turns, text } = await screen(5, [answer, "summary"], dispatched, true);
      expect(sent.join(" ")).toBe("turn turn turn fast turn fork turn");
      expect(text().split(FAILED).length - 1).toBe(1);
      expect(text()).toContain(`Fast model ${FAST} was not used`);
      expect(turns.at(-1)!.some((line) => line.startsWith("[Earlier conversation summary"))).toBe(
        true,
      );
    },
  );

  it.each([
    [400, "false", "fast"],
    ["refused", undefined, "fast fast fast fast"],
  ] as const)(
    "%s, dispatched %s: the active model is asked at once",
    async (answer, dispatched, first) => {
      const answers = first.split(" ").map(() => answer);
      const { sent, text } = await screen(4, [...answers, "summary"], dispatched, true);
      expect(sent.join(" ")).toBe(`turn turn turn ${first} fork turn`);
      expect(text()).not.toContain(FAILED);
    },
  );

  it("a gateway that fails every summary: each request once, then no more, and nothing of the chat is lost", async () => {
    const { sent, turns, text } = await screen(6, [500], "true", true);
    expect(sent.join(" ")).toBe("turn turn turn fast turn fork turn helper turn");
    expect(text().split(FAILED).length - 1).toBe(3);
    for (const n of [1, 2, 3, 4, 5, 6])
      expect(turns.at(-1)!.some((line) => line.includes(`message ${n}`))).toBe(true);
  });

  it("a typed /compact says so and sends nothing more; the next one uses the active model", async () => {
    const { sent, text, compact } = await screen(2, [500, "summary"], "true", true);
    await compact("compact: nothing folded");
    expect(sent.join(" ")).toBe("turn turn fast");
    expect(text()).toContain(`the fast model ${FAST} failed (`);
    expect(text()).toContain("Type /compact again to use openai/gpt-4o-mini");
    await compact("/compact: folded 2 earlier turns into a summary");
    expect(sent.join(" ")).toBe("turn turn fast helper");
  });

  it("a typed /compact leaves it out once after a failed fork, not every time", async () => {
    // The first fold: no connection for the fast model, then a fork that may have been paid.
    const { sent, compact } = await screen(
      3,
      ["refused", "refused", "refused", "refused", 500, "summary"],
      undefined,
      true,
    );
    expect(sent.join(" ")).toBe("turn turn turn fast fast fast fast fork");
    await compact("/compact: folded 3 earlier turns into a summary");
    expect(sent.at(-1)).toBe("helper");
    // One more turn, long enough to fold: the fast model is asked again.
    controller!.submit(MESSAGES[0]!.replace("message 1", "message 7"));
    await vi.waitFor(() => expect(sent.at(-1)).toBe("turn"), { timeout: 20_000 });
    await vi.waitFor(
      () => {
        controller!.dispatchSlash!("/compact --keep 0");
        expect(sent.at(-1)).toBe("fast");
      },
      { timeout: 20_000, interval: 1_000 },
    );
  });
});
