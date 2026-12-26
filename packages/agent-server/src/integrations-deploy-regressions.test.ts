import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModelRegistry, OPENAI_DEFAULT_MODELS } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { resolveOmegaAcpProvider } from "./acp-server.js";
import { waitForHealth, HealthWaitError } from "./deploy/health-wait.js";
import { localDockerList } from "./deploy/local-docker-list.js";
import type { DockerRunner } from "./deploy/local-docker-process.js";
import {
  writeLocalRecord,
  reservePendingBootstrap,
  consumePendingBootstrap,
  reservePendingCutover,
  readLocalRecord,
  localRecordGeneration,
  LOCAL_RECORD_SCHEMA,
} from "./deploy/local-record.js";

describe("agent-server deploy and ACP regressions", () => {
  it("honors OMEGA_BACKEND=openrouter in ACP server provider resolution", () => {
    const provider = resolveOmegaAcpProvider({
      env: {
        OMEGA_BACKEND: "openrouter",
        OMEGA_MODEL: "openai/gpt-4o-mini",
        OPENROUTER_API_KEY: "test-openrouter-key",
      },
    });
    expect(provider.id).toBe("openrouter:openai/gpt-4o-mini");
  });

  // Groq shut down llama-3.3-70b-versatile and OpenRouter removed anthropic/claude-sonnet-4.
  it.each([
    ["groq", "GROQ_API_KEY", "groq:openai/gpt-oss-120b"],
    ["openrouter", "OPENROUTER_API_KEY", "openrouter:anthropic/claude-sonnet-4.6"],
  ])("defaults ACP on %s to a model the provider still serves", (backend, keyName, id) => {
    // A home with no saved logins, so only the key below decides.
    const env = { OMEGA_HOME: path.join(tmpdir(), "omega-acp-no-logins"), [keyName]: "test-key" };
    expect(resolveOmegaAcpProvider({ env }).id).toBe(id);
    expect(resolveOmegaAcpProvider({ env: { ...env, OMEGA_BACKEND: backend } }).id).toBe(id);
  });

  /** Resolves `OMEGA_BACKEND=<backend>` with no model, in a home with no saved logins. */
  const backendOnly = (backend: string, env: Record<string, string> = {}) =>
    resolveOmegaAcpProvider({
      env: { OMEGA_HOME: path.join(tmpdir(), "omega-acp-no-logins"), OMEGA_BACKEND: backend, ...env },
    });

  it.each([
    ["deepseek", "deepseek"],
    ["moonshot", "moonshot"],
    ["kimi", "moonshot"],
    ["xai", "xai"],
    ["grok", "xai"],
    ["mistral", "mistral"],
    ["cerebras", "cerebras"],
    ["sambanova", "sambanova"],
    ["ollama", "ollama"],
  ])("gives OMEGA_BACKEND=%s with no model that vendor's own default", (backend, vendor) => {
    const model = builtinModelRegistry().endpoint(vendor, "api")!.defaultModel!;
    expect(model).not.toContain("gpt-4o");
    expect(backendOnly(backend, { [`${vendor.toUpperCase()}_API_KEY`]: "test-key" }).id).toBe(`${backend}:${model}`);
  });

  // As each names it in its own public list, read 2026-12-23. Helicone and Poe do not list the newer one.
  it.each([
    ["openai", "OPENAI_API_KEY", OPENAI_DEFAULT_MODELS.small],
    ["inference", "INFERENCE_API_KEY", OPENAI_DEFAULT_MODELS.small],
    ["aimlapi", "AIMLAPI_API_KEY", `openai/${OPENAI_DEFAULT_MODELS.small}`],
    ["llmgateway-providers", "LLMGATEWAY_API_KEY", `openai/${OPENAI_DEFAULT_MODELS.small}`],
    ["helicone", "HELICONE_API_KEY", "gpt-4o-mini"],
    ["poe", "POE_API_KEY", "gpt-4o-mini"],
  ])("gives OMEGA_BACKEND=%s OpenAI's small model as that vendor lists it", (backend, keyName, model) => {
    expect(backendOnly(backend, { [keyName]: "test-key" }).id).toBe(`${backend}:${model}`);
  });

  describe("OpenAI's small default", () => {
    const home = path.join(tmpdir(), "omega-acp-no-logins");
    const REFUSED = { error: { code: "model_not_found", type: "invalid_request_error", message: "The model does not exist or you do not have access to it." } };
    /** One turn with a tool, on a server that refuses `refused`; gives the requests that it got. */
    const turn = async (env: Record<string, string>, options: { refused?: string; status?: number; code?: string; now?: string; model?: string; stream?: boolean; denied?: string[]; listed?: string[] } = {}) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(options.now ?? "2026-12-23T12:00:00Z") });
      const sent: { url: string; body: Record<string, unknown> }[] = [];
      const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const provider = resolveOmegaAcpProvider({
          env: { OMEGA_HOME: home, ...env },
          ...(options.model !== undefined ? { model: options.model } : {}),
          modelRefusal: ({ id }) => (options.denied?.includes(id) === true ? `${id} is not permitted` : undefined),
          fetch: (async (url: unknown, init?: RequestInit) => {
            if (init?.body === undefined) return Response.json({ object: "list", data: (options.listed ?? ["openai/gpt-6-luna", "openai/gpt-4o-mini"]).map((id) => ({ id })) }); // the gateway's models
            const body = JSON.parse(String(init.body)) as Record<string, unknown>;
            sent.push({ url: String(url), body });
            if (body.model === options.refused) return Response.json({ error: { ...REFUSED.error, code: options.code ?? REFUSED.error.code } }, { status: options.status ?? 404 });
            const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }];
            if (body.stream === true && String(url).endsWith("/chat/completions"))
              return new Response(
                `data: ${JSON.stringify({ id: "r", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              );
            if (body.stream === true)
              return new Response(
                `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output } })}\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              );
            const choices = [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }];
            return Response.json({ id: "r", status: "completed", output, choices });
          }) as typeof fetch,
        });
        const tools = [{ name: "read", description: "Reads", inputSchema: { type: "object", properties: {} } }];
        const request = { messages: [{ role: "user", content: "hi" }], tools, modalities: ["text"] } as never;
        const streamed = async () => {
          let text = "";
          for await (const event of provider.stream!(request)) if (event.kind === "model.stream.delta") text += event.content ?? "";
          return text;
        };
        const answer = await (options.stream === true ? streamed() : provider.generate(request).then(({ content }) => content))
          .catch((error: Error) => error.message);
        return { answer, sent, log: log.mock.calls.map(([line]) => String(line)) };
      } finally {
        log.mockRestore();
        vi.useRealTimers();
      }
    };
    const KEY = { OPENAI_API_KEY: "test-key" };
    const GATEWAY_KEY = ["sk", "agentcc", "acp", "fixture", "12345678"].join("-");

    it("runs on the Responses API with OpenAI's own key", async () => {
      const { answer, sent } = await turn(KEY);
      expect(answer).toBe("ok");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ url: "https://api.openai.com/v1/responses", body: { model: "gpt-6-luna" } });
    });

    it.each([
      [404, false],
      [404, true],
      [403, false], // the project may not use the model
      [403, true],
    ])("goes on with the model before it when OpenAI answers %i model_not_found (stream: %s)", async (status, stream) => {
      const { answer, sent, log } = await turn(KEY, { refused: "gpt-6-luna", status, stream });
      expect(answer).toBe("ok");
      expect(sent.map(({ body }) => body.model)).toEqual(["gpt-6-luna", "gpt-4o-mini"]);
      expect(log).toEqual([
        "openai:gpt-6-luna is not available to this OpenAI account; using openai:gpt-4o-mini, the default before it. To choose another: OMEGA_MODEL\n",
      ]);
    });

    it.each([
      ["a model that was named", { model: "openai:gpt-6-luna" }],
      ["the day OpenAI ends the model before it", { now: "2027-01-14T00:00:00Z" }],
    ])("does not on %s", async (_name, options) => {
      const { answer, sent } = await turn(KEY, { refused: "gpt-6-luna", ...options });
      expect(answer).toContain("model_not_found");
      expect(sent).toHaveLength(1);
    });

    it.each([
      ["only the new one", ["openai:gpt-6-luna"], "gpt-4o-mini", 1],
      ["both, so the prompt is refused as before", ["openai:gpt-6-luna", "openai:gpt-4o-mini"], "gpt-6-luna", 0],
      ["only the model before it", ["openai:gpt-4o-mini"], "gpt-6-luna", 0],
    ])("the managed settings do not allow %s", async (_name, denied, model, lines) => {
      const { sent, log } = await turn(KEY, { denied });
      expect(sent.map(({ body }) => body.model)).toEqual([model]);
      expect(log).toHaveLength(lines);
      if (lines > 0) expect(log[0]).toContain("openai:gpt-6-luna is not allowed by the managed settings of this machine; using openai:gpt-4o-mini");
    });

    it("shows a 403 for another reason", async () => {
      const { answer, sent } = await turn(KEY, { refused: "gpt-6-luna", status: 403, code: "unsupported_country_region_territory" });
      expect(answer).toContain("403");
      expect(sent).toHaveLength(1);
    });

    it.each([
      ["OPENAI", "https://api.openai.com/v1"],
      ["OPENAI", "https://eu.api.openai.com/v1/"],
      ["OMEGA_MODEL", "https://api.openai.com/v1"],
      ["OMEGA_MODEL", "https://gateway.futureagi.com/v1/"],
    ])("goes to the new model at %s_BASE_URL=%s on the day OpenAI ends the one before it", async (name, address) => {
      const env = { [`${name}_BASE_URL`]: address, [`${name}_API_KEY`]: "test-key" };
      const before = await turn(env, { now: "2027-01-13T23:59:00Z" });
      expect(before.sent[0]!.body).toMatchObject({ model: "gpt-4o-mini" });
      // OpenAI takes tools for gpt-6-luna on Chat Completions only with reasoning off.
      const after = await turn(env, { now: "2027-01-14T00:00:00Z" });
      expect(after.sent[0]!.body).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none" });
    });

    it.each(["OPENAI", "OMEGA_MODEL"])("stays on the model before it at an own %s_BASE_URL, also after OpenAI has ended that", async (name) => {
      const env = { [`${name}_BASE_URL`]: "http://127.0.0.1:4000/v1", [`${name}_API_KEY`]: "test-key" };
      const before = await turn(env);
      expect(before.sent[0]!.body).toMatchObject({ model: "gpt-4o-mini" });
      expect(before.sent[0]!.body).not.toHaveProperty("reasoning_effort");
      const after = await turn(env, { now: "2027-01-14T00:00:00Z" });
      expect(after.sent[0]!.body).toMatchObject({ model: "gpt-4o-mini" });
      expect(after.sent[0]!.body).not.toHaveProperty("reasoning_effort");
      const named = await turn(env, { model: "gpt-6-luna" });
      expect(named.sent[0]!.body).not.toHaveProperty("reasoning_effort");
    });

    it("asks the Future AGI gateway without reasoning, because it speaks Chat Completions", async () => {
      const { sent } = await turn({ OMEGA_API_KEY: GATEWAY_KEY, AGENTCC_API_KEY: GATEWAY_KEY });
      expect(sent[0]!.url).toContain("/chat/completions");
      expect(sent[0]!.body).toMatchObject({ model: "openai/gpt-6-luna", reasoning_effort: "none" });
    });

    it.each([
      [404, "model_not_found", false],
      [404, "model_not_found", true],
      [403, "model_not_permitted", false],
    ])("goes on with the model before it on the same gateway after %i %s (stream: %s)", async (status, code, stream) => {
      const { answer, sent, log } = await turn({ OMEGA_API_KEY: GATEWAY_KEY, AGENTCC_API_KEY: GATEWAY_KEY }, {
        refused: "openai/gpt-6-luna", status, code, stream,
      });
      expect(answer).toBe("ok");
      expect(sent.map(({ body }) => body.model)).toEqual(["openai/gpt-6-luna", "openai/gpt-4o-mini"]);
      expect(log).toEqual([
        "openai:gpt-6-luna is not available to this Future AGI gateway account; using openai:gpt-4o-mini, the default before it. To choose another: OMEGA_MODEL\n",
      ]);
    });

    it("goes on with it too when the gateway does not list the new one for the key", async () => {
      const key = `${GATEWAY_KEY}-2`; // the list is kept per key
      const { answer, sent } = await turn({ OMEGA_API_KEY: key, AGENTCC_API_KEY: key }, { listed: ["openai/gpt-4o-mini"] });
      expect(answer).toBe("ok");
      expect(sent.map(({ body }) => body.model)).toEqual(["openai/gpt-4o-mini"]);
    });

    it("shows any other refusal of the gateway", async () => {
      const { answer, sent } = await turn({ OMEGA_API_KEY: GATEWAY_KEY, AGENTCC_API_KEY: GATEWAY_KEY }, {
        refused: "openai/gpt-6-luna", status: 403, code: "permission_denied",
      });
      expect(answer).toContain("permission_denied");
      expect(sent).toHaveLength(1);
    });
  });

  it("asks for a model when the vendor has no default, and names the variable that was set", () => {
    expect(() => backendOnly("bedrock", { AWS_BEARER_TOKEN_BEDROCK: "test-key", AWS_REGION: "us-east-1" })).toThrow(
      "OMEGA_BACKEND=bedrock needs a model, because Omega has no default model for it. Set OMEGA_MODEL to a model id from bedrock, as in OMEGA_MODEL=bedrock:<model id>.",
    );
    expect(() => backendOnly("requesty", { OMEGA_ACP_BACKEND: "requesty", REQUESTY_API_KEY: "test-key" })).toThrow("OMEGA_ACP_BACKEND=requesty needs a model");
    expect(backendOnly("requesty", { OMEGA_MODEL: "requesty:some/model", REQUESTY_API_KEY: "test-key" }).id).toBe("requesty:some/model");
    expect(() => backendOnly("nonesuch", { NONESUCH_API_KEY: "test-key" })).toThrow("Unknown model vendor 'nonesuch'");
  });

  it("fails fast in waitForHealth when /health reports terminal entryDiagnostics (env_unreadable)", async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        hits += 1;
        res.statusCode = 503;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            status: "unavailable",
            worker: "ready",
            entryDiagnostics: [{ id: "main", code: "env_unreadable" }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const startedAt = Date.now();
    let caught: unknown;
    try {
      await waitForHealth(`http://127.0.0.1:${port}`, {
        timeoutMs: 30_000,
        intervalMs: 100,
      });
    } catch (error) {
      caught = error;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const elapsedMs = Date.now() - startedAt;
    expect(caught).toBeInstanceOf(HealthWaitError);
    expect((caught as HealthWaitError).terminalEntryDiagnostics).toEqual([
      { id: "main", code: "env_unreadable" },
    ]);
    expect(hits).toBe(1);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("never labels an unhealthy newer candidate container as liveRevision during an interrupted cutover", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ldl-unhealthy-"));
    try {
      const cid1 = "1".repeat(64);
      const cid2 = "2".repeat(64);
      const baseRecord = {
        schema: LOCAL_RECORD_SCHEMA,
        name: "qa-py-app",
        prefix: "oss-test",
        current: 1,
        port: 41001,
        revisions: [
          {
            revision: 1,
            status: "live" as const,
            image: "oss-test-qa-py-app:r1",
            container: "oss-test-qa-py-app-r1",
            containerId: cid1,
            port: 41001,
            createdAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      };
      writeLocalRecord(dir, baseRecord);
      const gen0 = localRecordGeneration(readLocalRecord(dir, "qa-py-app"));
      reservePendingBootstrap(dir, baseRecord, gen0, {
        revision: 1,
        expectedAdmissionGeneration: 0,
        controlPort: 41991,
        candidateContainerId: cid1,
      });
      const gen1 = localRecordGeneration(readLocalRecord(dir, "qa-py-app"));
      consumePendingBootstrap(dir, "qa-py-app", gen1, {
        phase: "active",
        operationId: "bootstrap-inc-1",
        committedAdmissionGeneration: 1,
        runtime: {
          deploymentId: "qa-py-app",
          revision: 1,
          runtimeId: "rt-1",
          incarnation: "inc-1",
        },
      });
      const gen2 = localRecordGeneration(readLocalRecord(dir, "qa-py-app"));
      reservePendingCutover(
        dir,
        "qa-py-app",
        gen2,
        {
          operationId: "op-cutover-2",
          expectedAdmissionGeneration: 1,
          runtime: {
            deploymentId: "qa-py-app",
            revision: 2,
            runtimeId: "rt-2",
            incarnation: "inc-2",
          },
        },
        cid2,
        "http://127.0.0.1:41992",
      );

      const runner: DockerRunner = async () => ({
        code: 0,
        stdout: [
          "oss-test-qa-py-app-r2\toss-test\tqa-py-app\t2\trunning\t\t\tUp 7 minutes (unhealthy)",
          "oss-test-qa-py-app-r1\toss-test\tqa-py-app\t1\trunning\t127.0.0.1:41001->8080/tcp\t\tUp 14 minutes (healthy)",
        ].join("\n"),
        stderr: "",
      });

      const list = await localDockerList({ projectRoot: dir, docker: runner });
      expect(list).toHaveLength(1);
      expect(list[0]?.revision).toBe(1);
      expect(list[0]?.liveRevision).toBe(1);
      expect(list[0]?.pendingCutover).toMatchObject({
        fromRevision: 1,
        toRevision: 2,
        candidateHealth: "unhealthy",
      });
      expect(list[0]?.pendingCutover?.recoveryCommand).toContain(
        "omega deploy status --local-docker --name qa-py-app --prefix oss-test",
      );

      // Also verify that if committed r1 is not healthy during pending cutover, liveRevision is null (unknown), NEVER unhealthy r2.
      const runnerBothUnhealthy: DockerRunner = async () => ({
        code: 0,
        stdout: [
          "oss-test-qa-py-app-r2\toss-test\tqa-py-app\t2\trunning\t\t\tUp 7 minutes (unhealthy)",
          "oss-test-qa-py-app-r1\toss-test\tqa-py-app\t1\texited\t\t\tExited (1) 2 minutes ago",
        ].join("\n"),
        stderr: "",
      });
      const listUnknown = await localDockerList({ projectRoot: dir, docker: runnerBothUnhealthy });
      expect(listUnknown[0]?.liveRevision).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
