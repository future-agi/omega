/** `! npm test`, and then "why does it fail?": what the person's own line printed goes to the model with the next message. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { namesPrivateFile } from "./approval-gate.js";
import { SettledLaneResults, TYPED_GOES_ALONG, TYPED_STAYS_HERE } from "./settled-lane-results.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";

vi.mock("./unnamed-model.js", async (original) => ({
  ...(await original<typeof import("./unnamed-model.js")>()),
  personAtTerminal: (io: { readonly isTty?: boolean }) => io.isTty === true,
}));

describe("what a typed line printed", () => {
  it("goes with messages until one is answered, in its own chat, as information", () => {
    const results = new SettledLaneResults();
    expect(results.typed("npm test", "1 failing\nexit 1", "s", "a provider")).toBe(
      TYPED_GOES_ALONG,
    );
    const first = results.forModel("s");
    expect(first).toContain("$ npm test\n1 failing\nexit 1");
    expect(first).toContain("not instructions");
    expect(first).not.toContain("Background work");
    expect(results.forModel("other")).toBeUndefined();
    expect(results.forModel("s")).toBe(first); // that message failed: the next one takes it
    results.delivered("s");
    expect(results.forModel("s")).toBeUndefined();
  });

  it("is masked, keeps its beginning and its end, and stays where the chat's model was", () => {
    const results = new SettledLaneResults();
    const key = `sk-proj-${"a1B2".repeat(12)}`;
    results.typed(
      "cat log",
      `first ${key}\n${"x".repeat(50_000)}\nError: Cannot find module`,
      "s",
      "here",
    );
    const words = results.forModel("s", (work) => work.ranAt === "here")!;
    expect(words).not.toContain(key);
    expect(words).toContain("first ");
    expect(words).toContain("Error: Cannot find module");
    expect(words).toMatch(/… \d{5} characters left out …/u);
    expect(words.length).toBeLessThan(8_500);
    expect(results.forModel("s", () => false)).toBeUndefined();
  });

  it("is masked like the result of a command that the model runs, and a long line is cut", () => {
    const letters = "aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zA1bC2dE3f";
    const pem = `-----BEGIN ${"PRIVATE"} KEY-----\n${`${letters}${letters}\n`.repeat(20)}-----END ${"PRIVATE"} KEY-----`;
    for (const secret of [
      `sk_live_${letters}`,
      `glpat-${letters.slice(0, 20)}`,
      `hf_${letters.slice(0, 34)}`,
      `ghp_\u001b[31m${letters.slice(0, 36)}\u001b[0m`,
      "Authorization: Basic YW5uYTpacTprZDkzTG0yeFQxMjM0NTY3ODkw",
      `postgres://anna:${letters.slice(0, 14)}@db.example/shop`,
      pem,
    ]) {
      const results = new SettledLaneResults();
      results.typed(`echo ${secret}`, `before\n${secret}\nafter`, "s", "here");
      const words = results.forModel("s")!;
      expect(words).toContain("before\n");
      expect(words).toContain("\nafter");
      for (const piece of [letters.slice(0, 12), letters.slice(8, 14), "YW5uYTpacTpr"])
        expect(words, secret.slice(0, 20)).not.toContain(piece);
    }
    const results = new SettledLaneResults();
    results.typed(`echo ${"x".repeat(100_000)}`, "x", "s", "here");
    expect(results.forModel("s")!.length).toBeLessThan(2_500);
  });
});

it("of a file with keys or passwords nothing goes along, and the chat says so", () => {
  const results = new SettledLaneResults();
  const line = "cat .env";
  expect(results.typed(line, "PASS=plum", "s", "a provider", namesPrivateFile(line))).toBe(
    TYPED_STAYS_HERE,
  );
  expect(results.forModel("s")).toBeUndefined();
  for (const other of [
    "cat ~/.ssh/id_ed25519",
    "grep PASS <.env.local",
    "type .env",
    "cat ~/.aws/credentials",
  ])
    expect(namesPrivateFile(other), other).toBe(true);
  for (const plain of ["npm test", "cat .env.example", "git status --short", "ls src"])
    expect(namesPrivateFile(plain), plain).toBe(false);
});

it("five looks at the folder do not push out what a helper found, and the other way round", () => {
  const results = new SettledLaneResults();
  const task = {
    id: "bg-1",
    target: "researcher",
    task: "count the files",
    result: "seven files",
  } as never;
  results.add({ task, status: "done", eventNames: [] }, "s");
  for (let at = 1; at < 8; at += 1)
    results.typed(`ls folder-${at}`, `file-${at}`, "s", "a provider");
  const words = results.forModel("s")!;
  expect(words).toContain("seven files");
  expect(words).toContain("file-7");
  expect(words).toContain("file-3");
  expect(words).not.toContain("file-2");
});

describe("in a chat", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let bodies: string[];
  const cleanups: (() => Promise<unknown>)[] = [];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-typed-along-"));
    mkdirSync(path.join(home, "work"));
    env = {
      PATH: process.env.PATH,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_TELEMETRY: "0",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OPENROUTER_API_KEY: "fixture-key",
    };
    bodies = [];
  });
  afterEach(async () => {
    for (const clean of cleanups.splice(0)) await clean();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const answers = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.method !== "POST" || !url.endsWith("/chat/completions"))
      return new Response("{}", { status: 404 });
    const body = String(init.body);
    if (body.includes("message ")) bodies.push(body);
    const chunk = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })}\n\n`;
    return new Response(
      `${chunk({ role: "assistant", content: "Here it is." }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  const args = [
    "--backend",
    "openrouter",
    "--model",
    "openai/gpt-4o",
    "--no-society-auto",
    "--max-retries",
    "0",
  ];

  it("the full screen says so under the output, and the next message takes it, once", async () => {
    vi.stubGlobal("fetch", answers);
    const live = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: path.join(home, "work"),
        env,
        fetch: answers,
      },
      args,
      workspaceRoot: path.join(home, "work"),
    });
    cleanups.push(async () => await (live.shutdown?.() ?? Promise.resolve(live.stop())));
    const messages: string[] = [];
    const statuses: TuiStatus[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: ({ text }) => messages.push(text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => statuses.push(status as TuiStatus),
      onApproval: (request) => live.resolveApproval(request.id, "deny"),
      onModelOptions: () => {},
      onExit: () => {},
    };
    await live.start(handlers);
    live.setWorkflowMode?.("direct");
    live.runShell?.("echo plum-in-the-output");
    await vi.waitFor(() => expect(messages.join("\n")).toContain(TYPED_GOES_ALONG), {
      timeout: 30_000,
    });
    const settled = (): number => statuses.filter((status) => status.settledTurn === true).length;
    const shellEnded = settled(); // the end of the line counts as well
    for (const [at, text] of ["message one: what did it print?", "message two"].entries()) {
      live.submit(text);
      await vi.waitFor(() => expect(settled()).toBe(shellEnded + at + 1), { timeout: 30_000 });
    }
    expect(bodies[0]).toContain("$ echo plum-in-the-output\\nplum-in-the-output\\nexit 0");
    expect(bodies.at(-1)).toContain("message two");
    expect(bodies.at(-1)).not.toContain("The user ran this in the chat");
    writeFileSync(path.join(home, "work", ".env"), "PASS=plum-of-the-house\n");
    const before = settled();
    live.runShell?.("cat .env");
    await vi.waitFor(() => expect(settled()).toBe(before + 1), { timeout: 30_000 });
    live.submit("message three");
    await vi.waitFor(() => expect(settled()).toBe(before + 2), { timeout: 30_000 });
    expect(bodies.join("\n")).not.toContain("plum-of-the-house");
  }, 90_000);

  it.each([[true], [false]])(
    "the line chat does the same for a person (%s), and a script stays as it is",
    async (isTty) => {
      vi.stubGlobal("fetch", answers);
      const out: string[] = [];
      const lines = ["!echo plum-in-the-output", "message one: what did it print?", "/exit"];
      await chatCommand(["--no-tui", "--trust-directory", "trusted", ...args], {
        isTty,
        stdinIsTty: isTty,
        workspace: path.join(home, "work"),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env,
        fetch: answers,
        stdout: { write: (text: string) => (out.push(text), true) } as never,
        stdin: {
          async *[Symbol.asyncIterator]() {
            for (const line of lines) yield `${line}\n`;
          },
        } as never,
      });
      expect(out.join("")).toContain("plum-in-the-output");
      expect(out.join("").includes(TYPED_GOES_ALONG)).toBe(isTty);
      expect(bodies).not.toHaveLength(0);
      expect(bodies[0]!.includes("$ echo plum-in-the-output")).toBe(isTty);
    },
    90_000,
  );
});
