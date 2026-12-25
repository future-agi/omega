import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely } from "../config.js";
import { forgetLocalServerProbes } from "../../connect/local-server-probe.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiModelOption } from "./types.js";

/**
 * TUI-B06 (audit FR-02, run s13-pick-ollama-80): with a running Ollama, `/model` → Ollama → a model answered
 * "Ollama (local) is not configured; log in before switching to it." — the picker row said "no key needed",
 * and the stand-in server never saw a request. The switch now asks the server (GET /api/tags), binds the
 * installed model with no key, and the next turn is answered by that server.
 *
 * The Ollama stand-in is an HTTP server on 127.0.0.1 this file starts. Every request the controller makes goes
 * through `guardedFetch`, which refuses any other address (LM Studio's localhost:1234 included).
 */
// The chat ends a call to a provider on the internet after 5 minutes. Here after 200 ms, so that a test can outlast it.
vi.mock("@omega/core", async (load) => {
  const actual = await load<typeof import("@omega/core")>();
  return { ...actual, withModelProviderOperationDeadline: (provider: ModelProvider) => actual.withModelProviderOperationDeadline(provider, 200) };
});
const seen: string[] = [];
let answerAfterMs = 0;
let server: Server;
let origin = "";
let closedPort = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.method === "GET" && request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: "stub-model:latest" }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      let raw = "";
      request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
      request.on("end", async () => {
        await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
        const body = JSON.parse(raw) as { readonly stream?: boolean; readonly model?: string };
        seen.push(`model=${body.model ?? ""}`);
        const content = "Hello from the local stand-in.";
        if (body.stream === true) {
          const event = { id: "chatcmpl-local", model: body.model, choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const spare = createServer();
  await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
  closedPort = (spare.address() as AddressInfo).port;
  await new Promise<void>((resolve) => spare.close(() => resolve()));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const roots: string[] = [];
afterEach(() => {
  forgetLocalServerProbes();
  answerAfterMs = 0;
  seen.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const guardedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const allowed = url.startsWith(`${origin}/`) || url.startsWith(`http://127.0.0.1:${closedPort}/`);
  if (!allowed) throw new Error(`blocked in this test: ${url}`);
  return fetch(input, init);
}) as typeof fetch;

function controllerFor(ollamaHost: string) {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-local-server-"));
  roots.push(workspaceRoot);
  const controller = createLiveTuiController({
    args: ["--no-society-auto"],
    workspaceRoot,
    io: {
      env: {
        OMEGA_HOME: path.join(workspaceRoot, ".home"),
        OLLAMA_HOST: ollamaHost,
        OMEGA_MODELS_DEV_REFRESH: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
      } as NodeJS.ProcessEnv,
      fetch: guardedFetch,
    },
  });
  return { controller, workspaceRoot };
}

function collector(): { handlers: TuiEventHandlers; deltas: string[]; messages: TuiMessage[]; options: (readonly TuiModelOption[])[] } {
  const deltas: string[] = [];
  const messages: TuiMessage[] = [];
  const options: (readonly TuiModelOption[])[] = [];
  return {
    deltas,
    messages,
    options,
    handlers: {
      onMessage: (m) => messages.push(m),
      onStreamDelta: (t) => deltas.push(t),
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: (o) => options.push(o),
      onSocietyTree: () => {},
      onExit: () => {},
    },
  };
}

describe("a keyless local model server in the TUI (FR-02)", () => {
  it("a /model pick of a running Ollama asks it for its models and binds the installed one with no key", async () => {
    const { controller } = controllerFor(origin.replace("http://", ""));
    const switched = await controller.switchModel?.("ollama");
    expect(switched).toMatchObject({ ok: true, vendor: "ollama", model: "stub-model:latest" });
    // Then the status line asks for the window of the model it now shows.
    expect(seen.filter((line) => line !== "GET /api/ps")).toEqual(["GET /api/tags"]);
  });

  it("the next turn after the switch is answered by that server, on the installed model", async () => {
    const { controller } = controllerFor(origin);
    const c = collector();
    await controller.start(c.handlers);
    expect(await controller.switchModel?.("ollama", "stub-model")).toMatchObject({ ok: true, model: "stub-model:latest" });
    controller.submit("hello there");
    await vi.waitFor(() => expect([...c.deltas, ...c.messages.map((m) => m.text)].join("\n")).toContain("Hello from the local stand-in."), { timeout: 15_000 });
    expect(seen).toContain("model=stub-model:latest");
    expect(c.messages.map((m) => m.text).join("\n")).not.toContain("No AI model is connected");
    controller.stop();
  }, 30_000);

  it("a local model that takes longer than a provider on the internet may take still answers", async () => {
    answerAfterMs = 1_500;
    const { controller } = controllerFor(origin);
    const c = collector();
    await controller.start(c.handlers);
    expect(await controller.switchModel?.("ollama", "stub-model")).toMatchObject({ ok: true });
    controller.submit("hello there");
    await vi.waitFor(() => expect([...c.deltas, ...c.messages.map((m) => m.text)].join("\n")).toMatch(/Hello from the local stand-in\.|Message failed/u), { timeout: 15_000 });
    expect(c.messages.map((m) => m.text).join("\n")).not.toContain("Message failed");
    expect(c.deltas.join("")).toContain("Hello from the local stand-in.");
    controller.stop();
  }, 30_000);

  it("a provider chosen before the session is up answers the first message", async () => {
    const { controller } = controllerFor(origin);
    const c = collector();
    // Bound with no runtime to bind to yet (liveRebound false): the start that follows must not put the echo back.
    expect(await controller.switchModel?.("ollama")).toMatchObject({ ok: true, model: "stub-model:latest", liveRebound: false });
    await controller.start(c.handlers);
    controller.submit("hello there");
    await vi.waitFor(() => expect([...c.deltas, ...c.messages.map((m) => m.text)].join("\n")).toContain("Hello from the local stand-in."), { timeout: 15_000 });
    expect(seen).toContain("model=stub-model:latest");
    controller.stop();
  }, 30_000);

  it("a model the server does not have is refused with the installed list", async () => {
    const { controller } = controllerFor(origin);
    expect(await controller.switchModel?.("ollama", "llama3.3")).toEqual({
      ok: false,
      reason: "llama3.3 is not installed on Ollama (local) (installed: stub-model:latest): pick one of those, or run `ollama pull llama3.3`.",
    });
  });

  it("a server that is not running is refused with the command that starts it", async () => {
    const { controller } = controllerFor(`127.0.0.1:${closedPort}`);
    expect(await controller.switchModel?.("ollama", "llama3.3")).toEqual({
      ok: false,
      reason: `Ollama (local) is not running at http://127.0.0.1:${closedPort}: start it with \`ollama serve\`, then pick it again.`,
    });
  });

  it("refreshModelOptions pushes the running server as configured, on an installed model", async () => {
    const { controller } = controllerFor(origin);
    const c = collector();
    await controller.start(c.handlers);
    const before = c.options.at(-1)?.find((o) => o.vendor === "ollama");
    expect(before).toMatchObject({ configured: false, via: "local", defaultModel: "llama3.3" });
    const pushes = c.options.length;
    controller.refreshModelOptions?.();
    // The current list is pushed at once (`/model refresh` shows it without waiting); the probe's answer is the push after it.
    await vi.waitFor(() => {
      expect(c.options.length).toBeGreaterThan(pushes);
      expect(c.options.at(-1)?.find((o) => o.vendor === "ollama")).toMatchObject({ configured: true, via: "local", defaultModel: "stub-model:latest" });
    }, { timeout: 15_000 });
    expect(seen).toContain("GET /api/tags");
    controller.stop();
  }, 30_000);

  it("first-run setup completes on a running Ollama and saves it for the project", async () => {
    const { controller, workspaceRoot } = controllerFor(origin);
    expect(await controller.completeOnboarding?.("ollama")).toMatchObject({ ok: true, backend: "ollama", model: "stub-model:latest" });
    expect(pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot)))).toMatchObject({ backend: "ollama", model: "stub-model:latest" });
  });

  it("a pasted key the provider refuses is not saved; one that is saved names the variable used before it", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-pasted-key-"));
    roots.push(workspaceRoot);
    let status = 401;
    const env = { OMEGA_HOME: path.join(workspaceRoot, ".home"), GROQ_API_KEY: "test-old-value", OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv;
    const controller = createLiveTuiController({ args: ["--no-society-auto"], workspaceRoot, io: { env, fetch: (async () => new Response("{}", { status })) as typeof fetch } });
    expect(await controller.loginApiKey?.("groq", "test-new-value")).toMatchObject({ ok: false, keyRefused: true });
    expect(existsSync(path.join(workspaceRoot, ".home", "connect.json"))).toBe(false);
    status = 200;
    expect(await controller.loginApiKey?.("groq", "test-new-value")).toMatchObject({ ok: true, notInUse: expect.stringContaining("GROQ_API_KEY in the environment is used first") });
    delete env.GROQ_API_KEY;
    expect(await controller.loginApiKey?.("groq", "test-new-value")).toEqual({ ok: true, vendor: "groq" });
    expect(await controller.loginApiKey?.("nvidia", "test-new-value")).toEqual({ ok: true, vendor: "nvidia", notChecked: expect.stringContaining("Your first question will show whether it works.") });
  });

  it("a cloud vendor with no key is still refused (the App asks for its key first)", async () => {
    const { controller } = controllerFor(origin);
    expect(await controller.switchModel?.("together")).toEqual({
      ok: false,
      reason: "Together AI is not configured; log in before switching to it.",
    });
    expect(seen).toEqual([]);
  });
});
