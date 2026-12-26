import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

/**
 * The full-screen chat on an address of one's own that was saved without a model, with the real controller and a real server. It used to
 * end in "no backend" and "reading your settings", where nothing that was typed went anywhere.
 */
const { render, cleanup } = createTrackedInkRenderer();
const STATUS: TuiStatus = {
  model: "own",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "starting",
};
let home = "",
  place = "",
  hangs = false;
/** The models that the server has; undefined for one that gives no list and takes every name. */
let has: readonly string[] | undefined;
let asked: string[] = [];
let server: Server;
let controller: ChatTuiController | undefined;

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-app-unlisted-"));
  mkdirSync(path.join(home, "work"));
  asked = [];
  hangs = false;
  has = undefined;
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (piece: Buffer) => (body += piece.toString()));
    request.on("end", () => {
      if (!request.url!.endsWith("/chat/completions")) {
        if (hangs) return;
        if (has === undefined || !request.url!.endsWith("/models"))
          response.writeHead(404).end("{}");
        else
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ data: has.map((id) => ({ id })) }));
        return;
      }
      const { model, messages } = JSON.parse(body) as {
        model: string;
        messages: { role: string; content: unknown }[];
      };
      if (has !== undefined && !has.includes(model)) {
        response.writeHead(404, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              message: `The model \`${model}\` does not exist.`,
              type: "invalid_request_error",
              code: "model_not_found",
            },
          }),
        );
        return;
      }
      asked.push(
        `${model}: ${JSON.stringify(messages.filter(({ role }) => role === "user").at(-1)?.content)}`,
      );
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "All fine." }, finish_reason: null }] })}\n\n`,
      );
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  place = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: { own: { baseUrl: `http://${place}/v1`, auth: { env: "OWN_KEY" } } },
    }),
  );
});
afterEach(async () => {
  cleanup();
  await controller?.shutdown?.();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

function open(...args: string[]) {
  const env = {
    HOME: home,
    OMEGA_HOME: home,
    OWN_KEY: "made-up-key-0001",
    OMEGA_TELEMETRY: "0",
  } as NodeJS.ProcessEnv;
  const workspaceRoot = path.join(home, "work");
  controller = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
    args,
    workspaceRoot,
  });
  const { stdin, lastFrame } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      env={env}
      workspaceRoot={workspaceRoot}
      columns={100}
    />,
  );
  const frame = (): string => (lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
  const sees = (text: string | RegExp) =>
    vi.waitFor(() => expect(frame()).toMatch(text), { timeout: 20_000 });
  return { stdin, frame, sees };
}

describe("a chat on an address that was saved without a model", () => {
  it("answers with the model that was named", async () => {
    const { stdin, sees, frame } = open("--backend", "own", "--model", "stub-large");
    await sees("asks first");
    stdin.write("hello there");
    await sees("hello there");
    stdin.write("\r");
    await sees("All fine.");
    expect(asked).toEqual([expect.stringMatching(/^stub-large: .*hello there/u)]);
    expect(frame()).not.toContain("no backend");
  }, 60_000);

  it("is ready although the address never answers, keeps a message, asks for the name and then sends it", async () => {
    hangs = true;
    const { stdin, sees, frame } = open("--backend", "own");
    await sees("Which model does this server have?");
    expect(frame()).toContain("asks first");
    expect(frame()).toContain("has not answered yet");
    for (const letter of "hello there") stdin.write(letter);
    await sees("❯ hello there");
    stdin.write("\r");
    await sees("Your message is kept");
    await sees("Which model does this server have?");
    stdin.write("stub-large");
    await sees("❯ stub-large");
    stdin.write("\r");
    await sees("All fine.");
    expect(asked).toEqual([expect.stringMatching(/^stub-large: .*hello there/u)]);
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(path.join(home, "models.json"), "utf8")).models).toEqual([
        { id: "stub-large", provider: "own" },
      ]),
    );
  }, 60_000);

  it("a name with a slip leads to the models that the server has, and is never saved", async () => {
    hangs = true;
    const { stdin, sees } = open("--backend", "own");
    await sees("Which model does this server have?");
    stdin.write("stub-lrage");
    await sees("❯ stub-lrage");
    hangs = false;
    has = ["stub-large", "stub-small"];
    stdin.write("\r");
    await sees("main · stub-lrage");
    stdin.write("hello there");
    await sees("❯ hello there");
    stdin.write("\r");
    await sees("own does not have stub-lrage");
    await sees(/❯ stub-large/u);
    await new Promise((done) => setTimeout(done, 1_200)); // an Enter right after a list opened is not taken
    stdin.write("\r");
    await sees("main · stub-large");
    await sees("❯ hello there"); // the message is back in the box
    stdin.write("\r");
    await sees("All fine.");
    expect(asked).toEqual([expect.stringMatching(/^stub-large: .*hello there/u)]);
    expect(readFileSync(path.join(home, "models.json"), "utf8")).not.toContain("stub-lrage");
  }, 60_000);

  it("goes on by itself with the message that waits once the server answers", async () => {
    hangs = true;
    const { stdin, sees } = open("--backend", "own");
    await sees("Which model does this server have?");
    stdin.write("hello there");
    await sees("❯ hello there");
    stdin.write("\r");
    await sees("Your message is kept");
    await sees("Which model does this server have?");
    hangs = false;
    has = ["text-embedding-3-large", "stub-large", "stub-small"];
    server.closeAllConnections();
    await sees("All fine.");
    expect(asked).toEqual([expect.stringMatching(/^stub-large: .*hello there/u)]);
  }, 60_000);

  it("a slash in the empty question opens the commands, and Esc leaves the question", async () => {
    const { stdin, sees } = open("--backend", "own");
    await sees("does not say which models it has");
    stdin.write("/");
    await sees(/❯ model +Choose the AI model/u);
    stdin.write("\r");
    await sees("Which model does this server have?");
    stdin.write("\u001b");
    await sees("Choose a model");
    stdin.write("\u001b");
    await sees("First choose a model: /model");
  }, 60_000);
});
