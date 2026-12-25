import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  chooseLocalServerModel,
  forgetLocalServerProbes,
  installedModelMatch,
  localServerModelIds,
  localServerNotRunningText,
  localServerProbeUrl,
  localServerStatusText,
  probeLocalServer,
  rememberedLocalServerModels,
  withProbedLocalServers,
  type LocalServerProbeResult
} from "./local-server-probe.js";
import { suggestedOllamaModel } from "./ollama-model-suggestion.js";

/**
 * TUI-B06 (audit FR-02, FR-04): a keyless local model server is asked, not assumed. These run against a real
 * HTTP server on 127.0.0.1 that this file starts (an Ollama stand-in), and a refused port; nothing else is called.
 */
const seen: string[] = [];
let server: Server;
let port = 0;
let closedPort = 0;

beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: "stub-model:latest" }, { name: "qwen3:8b" }, { model: "stub-model:latest" }] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  const spare = createServer();
  await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
  closedPort = (spare.address() as AddressInfo).port;
  await new Promise<void>((resolve) => spare.close(() => resolve()));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
afterEach(() => {
  forgetLocalServerProbes();
  seen.length = 0;
});

describe("probeLocalServer", () => {
  it("asks OLLAMA_HOST /api/tags once and lists the installed models, deduplicated, in the server's order", async () => {
    const probe = await probeLocalServer("ollama", { env: { OLLAMA_HOST: `127.0.0.1:${port}` } });
    expect(seen).toEqual(["GET /api/tags"]);
    expect(probe).toEqual({
      vendor: "ollama",
      origin: `http://127.0.0.1:${port}`,
      url: `http://127.0.0.1:${port}/api/tags`,
      running: true,
      listed: true,
      models: ["stub-model:latest", "qwen3:8b"],
      status: 200
    });
    expect(localServerStatusText(probe)).toBe("running · 2 models");
    expect(rememberedLocalServerModels("ollama")).toEqual(["stub-model:latest", "qwen3:8b"]);
    expect(rememberedLocalServerModels("ollama", "qwen3:8b")).toEqual(["qwen3:8b", "stub-model:latest"]);
  });

  it("a refused connection is a server that is not running, with the command that starts it", async () => {
    const probe = await probeLocalServer("ollama", { env: { OLLAMA_HOST: `http://127.0.0.1:${closedPort}/v1` } });
    expect(probe).toMatchObject({ running: false, listed: false, models: [], origin: `http://127.0.0.1:${closedPort}` });
    expect(localServerNotRunningText(probe)).toBe(`Ollama (local) is not running at http://127.0.0.1:${closedPort}: start it with \`ollama serve\``);
    expect(localServerStatusText(probe)).toBe("not running: start it with `ollama serve`");
    expect(rememberedLocalServerModels("ollama")).toBeUndefined();
  });

  it("an answer that is not a model list leaves the server running but unlisted", async () => {
    const probe = await probeLocalServer("lmstudio", {
      fetch: (async () => new Response("no", { status: 401 })) as typeof fetch
    });
    expect(probe).toMatchObject({ vendor: "lmstudio", running: true, listed: false, status: 401, origin: "http://localhost:1234" });
    expect(localServerStatusText(probe)).toBe("running");
  });

  it("reads LM Studio's /v1/models (data[].id)", async () => {
    const urls: string[] = [];
    const probe = await probeLocalServer("lmstudio", {
      fetch: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ object: "list", data: [{ id: "qwen2.5-7b-instruct" }] }), { status: 200 });
      }) as typeof fetch
    });
    expect(urls).toEqual(["http://localhost:1234/v1/models"]);
    expect(probe.models).toEqual(["qwen2.5-7b-instruct"]);
  });

  it("gives up after the timeout instead of waiting on a server that never answers", async () => {
    const started = Date.now();
    const probe = await probeLocalServer("ollama", {
      env: {},
      timeoutMs: 50,
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch
    });
    expect(probe.running).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(probe.url).toBe("http://localhost:11434/api/tags");
  });
});

describe("the model to bind", () => {
  const running = (models: readonly string[]): LocalServerProbeResult => ({
    vendor: "ollama", origin: "http://127.0.0.1:11434", url: "http://127.0.0.1:11434/api/tags", running: true, listed: true, models, status: 200
  });

  it("binds a requested model that is installed; a bare name means :latest", () => {
    expect(chooseLocalServerModel(running(["stub-model:latest"]), "stub-model", "pick it again")).toEqual({ ok: true, model: "stub-model:latest" });
    expect(installedModelMatch(["llama3.3:70b"], "llama3.3")).toBeUndefined();
  });

  it("with none requested, binds the vendor default when installed, else the first installed model", () => {
    expect(chooseLocalServerModel(running(["qwen3:8b", "llama3.3:latest"]), undefined, "x")).toEqual({ ok: true, model: "llama3.3:latest" });
    expect(chooseLocalServerModel(running(["qwen3:8b"]), undefined, "x")).toEqual({ ok: true, model: "qwen3:8b" });
  });

  it("refuses a model the server does not have, naming what it has and how to install it", () => {
    expect(chooseLocalServerModel(running(["stub-model:latest"]), "llama3.3", "pick it again")).toEqual({
      ok: false,
      reason: "llama3.3 is not installed on Ollama (local) (installed: stub-model:latest): pick one of those, or run `ollama pull llama3.3`."
    });
  });

  it("refuses a server with nothing installed, and one that is not running", () => {
    const { model, note } = suggestedOllamaModel("http://127.0.0.1:11434");
    expect(chooseLocalServerModel(running([]), undefined, "pick it again")).toEqual({
      ok: false,
      reason: `Ollama (local) is running at http://127.0.0.1:11434 but has no models installed: run \`ollama pull ${model}\` (${note}), then pick it again.`
    });
    expect(chooseLocalServerModel(running([]), "gemma3:1b", "pick it again")).toMatchObject({
      reason: "Ollama (local) is running at http://127.0.0.1:11434 but has no models installed: run `ollama pull gemma3:1b`, then pick it again."
    });
    expect(chooseLocalServerModel({ ...running([]), running: false, listed: false }, undefined, "run `omega setup` again")).toEqual({
      ok: false,
      reason: "Ollama (local) is not running at http://127.0.0.1:11434: start it with `ollama serve`, then run `omega setup` again."
    });
  });
});

describe("model options after a probe", () => {
  const before = [
    { vendor: "ollama", label: "Ollama (local)", defaultModel: "llama3.3", configured: false, via: "local" as const },
    { vendor: "lmstudio", label: "LM Studio (local)", defaultModel: "local-model", configured: false, via: "local" as const },
    { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: false, via: "none" as const }
  ];

  it("a running server with models counts as configured on an installed model, with its status; other rows are untouched", async () => {
    expect(withProbedLocalServers(before)).toEqual(before);
    await probeLocalServer("ollama", { env: { OLLAMA_HOST: `127.0.0.1:${port}` } });
    expect(withProbedLocalServers(before)).toEqual([
      { ...before[0]!, configured: true, defaultModel: "stub-model:latest", serverStatus: "running · 2 models" },
      before[1],
      before[2]
    ]);
  });

  it("a server that is down, or has nothing installed, keeps its row unconfigured and says why", async () => {
    await probeLocalServer("ollama", { env: { OLLAMA_HOST: `127.0.0.1:${closedPort}` } });
    await probeLocalServer("lmstudio", {
      fetch: (async () => new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 })) as typeof fetch
    });
    expect(withProbedLocalServers(before)).toEqual([
      { ...before[0]!, serverStatus: "not running: start it with `ollama serve`" },
      { ...before[1]!, serverStatus: "running · no models installed" },
      before[2]
    ]);
  });

  it("reads both answer shapes and ignores rows without an id", () => {
    expect(localServerModelIds("ollama", { models: [{ name: "a" }, {}, { name: " " }, "b"] })).toEqual(["a"]);
    expect(localServerModelIds("lmstudio", { data: [{ id: "m" }] })).toEqual(["m"]);
    expect(localServerModelIds("ollama", { data: [] })).toBeUndefined();
    expect(localServerProbeUrl("ollama", { OLLAMA_HOST: "https://box.local:8080/" })).toEqual({
      origin: "https://box.local:8080",
      url: "https://box.local:8080/api/tags"
    });
  });

  it("BUG-011: skips safety-classifier and embedding models when selecting a default chat model", () => {
    const picked = chooseLocalServerModel(
      {
        vendor: "ollama",
        origin: "http://127.0.0.1:11434",
        url: "http://127.0.0.1:11434/api/tags",
        running: true,
        listed: true,
        models: ["llama-guard3:1b", "nomic-embed-text:latest", "qwen3:8b"]
      },
      undefined,
      "run `omega setup` again"
    );
    expect(picked).toEqual({ ok: true, model: "qwen3:8b" });
  });
});
