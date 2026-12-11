import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "./chat-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { setupCommand } from "./setup-command.js";

function capture(): { stdout: { write(v: string): boolean }; text: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => (buf.push(v), true) }, text: () => buf.join("") };
}

describe("omega setup (non-interactive pointer)", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-nontty-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-nontty-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  it("prints a compact pointer instead of the contract sheet when there is no terminal", async () => {
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });
    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("omega setup is interactive — run it in a terminal.");
    // login reads the key only from --key (a bare value after --api-key is ignored), and a bare `omega chat` stays on echo.
    expect(text).toContain("Non-interactive: omega login <vendor> --api-key --key <key>, then omega chat --backend <vendor>.");
    expect(text).toMatch(/Local model servers, no key needed: ollama, lmstudio/u);
    expect(text.split("\n").find((line) => line.startsWith("Vendors: "))?.split("Local model servers")[0]).not.toMatch(/ollama|lmstudio/u);
    expect(text).toContain("Vendors: ");
    expect(text).toContain("Details: omega setup --json");
    // The full contract sheet stays behind --json.
    expect(text).not.toContain("chat setup contract:");
    expect(text).not.toContain("Three ways to connect");
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(5);
  });

  it("keeps the full machine receipt behind --json", async () => {
    const out = capture();
    const code = await setupCommand(["--json"], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as { setupOnboarding: { protocol: string; supportedVendors: unknown[] } };
    expect(parsed.setupOnboarding.protocol).toBe("omega-setup-chat-onboarding/v0");
    expect(parsed.setupOnboarding.supportedVendors.length).toBeGreaterThan(0);
  });
});

describe("omega setup --answers rejects an unknown backend before any check or write (F-056)", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-backend-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-backend-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  function io(out: ReturnType<typeof capture>, env: NodeJS.ProcessEnv = {}) {
    return {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OMEGA_PROVIDERS_FILE: path.join(home, "providers.json"), ...env } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    };
  }

  it("an unknown backend exits 1 and writes no project config", async () => {
    const out = capture();
    const code = await setupCommand(
      ["--answers", JSON.stringify({ backend: "nope-vendor", model: "x" }), "--apply", "--check", "--yes", "--json"],
      io(out)
    );
    expect(code).toBe(1);
    const receipt = (JSON.parse(out.text()) as { setupBootstrap: { ok: boolean; writes: boolean; reason: string; backend: string } }).setupBootstrap;
    expect(receipt).toMatchObject({ ok: false, writes: false, reason: "unknown_backend", backend: "nope-vendor" });
    expect(existsSync(path.join(workspace, ".omega/chat.config.json"))).toBe(false);

    const text = capture();
    expect(await setupCommand(["--answers", JSON.stringify({ backend: "nope-vendor" }), "--dry-run", "--check"], io(text))).toBe(1);
    expect(text.text()).toContain("unknown backend nope-vendor");
  });

  it("the echo backend is unchanged: --apply --check --yes writes the config", async () => {
    const out = capture();
    const code = await setupCommand(
      ["--answers", JSON.stringify({ backend: "echo", model: "echo" }), "--apply", "--check", "--yes", "--json"],
      io(out)
    );
    expect(code).toBe(0);
    expect((JSON.parse(out.text()) as { setupBootstrap: { ok: boolean; writes: boolean } }).setupBootstrap).toMatchObject({ ok: true, writes: true });
    const written = JSON.parse(readFileSync(path.join(workspace, ".omega/chat.config.json"), "utf8")) as { backend?: string };
    expect(written.backend).toBe("echo");
  });

  it("a registered custom provider is not rejected as unknown", async () => {
    writeFileSync(path.join(home, "providers.json"), JSON.stringify({
      providers: [{ id: "my-llm", kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "MY_LLM_KEY", defaultModel: "m1" }]
    }));
    const out = capture();
    const code = await setupCommand(
      ["--answers", JSON.stringify({ backend: "my-llm", model: "m1" }), "--dry-run", "--check", "--json"],
      io(out)
    );
    const receipt = (JSON.parse(out.text()) as { setupBootstrap: { reason?: string } }).setupBootstrap;
    expect(receipt.reason).not.toBe("unknown_backend");
    expect(code).toBe(0);
  });
});

describe("omega setup (interactive) with a local model server", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-local-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-local-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  /** An Ollama stand-in: `/api/tags` lists `models`, or the connection is refused. Records every URL asked. */
  function ollamaFetch(models: readonly string[] | "refused"): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (models === "refused") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }), { status: 200 });
    }) as typeof fetch;
    return { fetch: impl, urls };
  }

  it("does not ask ollama for a key it does not need: Enter asks the server, saves backend and model, and says so", async () => {
    // The wizard asked "Paste your ollama API key" and exited 1 on Enter, while `omega chat --backend ollama` needs none.
    // TUI-B06 (audit FR-04, run s31-setup-ollama): Enter then printed "Nothing stored" and saved nothing, so the
    // next `omega chat` had no model. It now asks the server and saves backend + model in <omega home>/config.json.
    const out = capture();
    const prompts: string[] = [];
    const answers = ["ollama", ""];
    const server = ollamaFetch(["stub-model:latest"]);
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OLLAMA_HOST: "127.0.0.1:18081" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: server.fetch,
      prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "")
    });
    expect(code).toBe(0);
    expect(prompts[1]).toContain("ollama is a local model server and needs no key");
    expect(server.urls).toEqual(["http://127.0.0.1:18081/api/tags"]);
    const file = path.join(home, "config.json");
    expect(out.text()).toContain("ollama is running at http://127.0.0.1:18081 (1 model installed).\n");
    expect(out.text()).toContain(`Saved: \`omega chat\` now uses ollama/stub-model:latest (${file}).\n`);
    expect(out.text()).not.toContain("Nothing stored");
    expect(out.text().slice(out.text().indexOf("ollama is running"))).not.toContain("omega login");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ backend: "ollama", model: "stub-model:latest" });
    expect(existsSync(path.join(home, "connect.json"))).toBe(false);
  });

  it("keeps the rest of the user config, and writes under its `chat` block when it has one", async () => {
    const file = path.join(home, "config.json");
    writeFileSync(file, `${JSON.stringify({ chat: { plain: true, mcpServers: [{ name: "fs", command: "fs-mcp" }] }, other: 1 })}\n`);
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch(["qwen3:8b", "llama3.3:latest"]).fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      chat: { plain: true, mcpServers: [{ name: "fs", command: "fs-mcp" }], backend: "ollama", model: "llama3.3:latest" },
      other: 1
    });
  });

  it("a server that is not running saves nothing, names the command that starts it, and exits 1", async () => {
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch("refused").fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(1);
    expect(out.text()).toContain(
      "Ollama (local) is not running at http://localhost:11434: start it with `ollama serve`, then run `omega setup` again. Nothing saved.\n"
    );
    expect(existsSync(path.join(home, "config.json"))).toBe(false);
  });

  it("a server that answers without a model list: the model is saved unchecked, and the command says so", async () => {
    // An error or non-JSON answer to /api/tags counts as running with no list. The default model was saved and only
    // "Saved: …" was printed, so nothing said the model had not been checked against the server.
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: (async () => new Response("not json", { status: 500 })) as typeof fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(0);
    const file = path.join(home, "config.json");
    expect(out.text()).toContain(
      "ollama answered at http://localhost:11434 without a model list, so llama3.3 is saved without checking that it is installed.\n" +
      `Saved: \`omega chat\` now uses ollama/llama3.3 (${file}).\n`
    );
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ backend: "ollama", model: "llama3.3" });
  });

  it("a model named in OMEGA_OLLAMA_MODEL must be installed: otherwise nothing is saved and the installed ones are named", async () => {
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OMEGA_OLLAMA_MODEL: "qwen3:8b" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch(["stub-model:latest"]).fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(1);
    expect(out.text()).toContain(
      "qwen3:8b is not installed on Ollama (local) (installed: stub-model:latest): set OMEGA_OLLAMA_MODEL to one of those, " +
      "or run `ollama pull qwen3:8b`. Nothing saved.\n"
    );
    expect(existsSync(path.join(home, "config.json"))).toBe(false);
  });

  it("says when this project's chat config chooses another backend", async () => {
    const projectFile = path.join(workspace, ".omega", "chat.config.json");
    mkdirSync(path.dirname(projectFile), { recursive: true });
    writeFileSync(projectFile, `${JSON.stringify({ chat: { backend: "groq", model: "llama-3.3-70b-versatile" } })}\n`);
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch(["stub-model:latest"]).fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(0);
    expect(out.text()).toContain(
      `Saved ollama/stub-model:latest in ${path.join(home, "config.json")}, but ${projectFile} chooses groq/llama-3.3-70b-versatile ` +
      "for this project: `omega chat --backend ollama --model stub-model:latest` uses ollama here.\n"
    );
  });

  it("an API-key vendor still refuses an empty key", async () => {
    const out = capture();
    const answers = ["groq", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(1);
    expect(out.text()).toContain("No key entered; nothing stored.");
  });
});

describe("omega setup asks before an anthropic API key replaces a quarantined Claude subscription token", () => {
  let home: string;
  let workspace: string;
  let store: OmegaConnectStore;
  const TOKEN = ["sk", "ant", "oat01", "SETUPtoken6363"].join("-");
  const KEY = "sk-ant-api03-SETUPkey6464";
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-token-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-token-ws-"));
    store = new OmegaConnectStore({ dir: home });
    await store.setCredential({ vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret(TOKEN, "anthropic-oauth"), source: "login" });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  async function run(answers: string[]): Promise<{ code: number; text: string; prompts: string[] }> {
    const out = capture();
    const prompts: string[] = [];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store,
      workspaceRoot: workspace,
      prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "")
    });
    return { code, text: out.text(), prompts };
  }

  it("says so, and any answer but y stores nothing", async () => {
    const before = readFileSync(store.file, "utf8");
    const r = await run(["anthropic", KEY, "n"]);
    expect(r.code).toBe(1);
    expect(r.prompts[2]).toBe("Replace the token with this API key? Type y to replace it: ");
    expect(r.text).toContain(
      `The anthropic entry in ${store.file} is a Claude subscription token an earlier version stored, kept in ` +
        `quarantine (${new RedactedSecret(TOKEN, "anthropic-oauth").preview()}); this API key replaces it.\nNot stored; the token is kept.\n`
    );
    expect(r.text).not.toContain(TOKEN);
    expect(r.text).not.toContain(KEY);
    expect(readFileSync(store.file, "utf8")).toBe(before);
  });

  it("a typed y replaces the token with the key", async () => {
    const r = await run(["anthropic", KEY, "y"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("✓ Stored anthropic API key.");
    const stored = (await store.load()).credentials.anthropic;
    expect(stored?.authMode).toBe("apiKey");
    expect(stored?.secret.reveal()).toBe(KEY);
    // BUG-001: saving an API key also writes default backend/model into config.json so `omega chat` launches on it.
    expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"))).toMatchObject({ backend: "anthropic" });
  });

  it("BUG-018: unknown vendor input returns exit code 2 instead of silently saying Skipped", async () => {
    const r = await run(["notavendor"]);
    expect(r.code).toBe(2);
    expect(r.text).toContain("Unknown vendor");
    expect(r.text).not.toContain("Skipped.");
  });
});

describe("OME-1556 AC3: setup then plain chat from a second directory with a clean HOME", () => {
  let cleanHome: string;
  let firstDir: string;
  let secondDir: string;
  let server: Server;
  let baseUrl: string;
  const seenAuthHeaders: string[] = [];
  const seenModels: string[] = [];
  const STORED_KEY = ["sk", "proj", "ome1556", "seconddir", "fixture123456"].join("-");

  beforeEach(async () => {
    cleanHome = mkdtempSync(path.join(tmpdir(), "omega-ome1556-home-"));
    firstDir = mkdtempSync(path.join(tmpdir(), "omega-ome1556-dir-a-"));
    secondDir = mkdtempSync(path.join(tmpdir(), "omega-ome1556-dir-b-"));
    seenAuthHeaders.length = 0;
    seenModels.length = 0;

    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seenAuthHeaders.push(String(req.headers.authorization ?? ""));

      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/responses")) {
        const parsed = raw ? (JSON.parse(raw) as { model?: string; stream?: boolean }) : {};
        const model = String(parsed.model ?? "gpt-4o");
        seenModels.push(model);
        if (parsed.stream === true && url.pathname === "/v1/chat/completions") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "chatcmpl_ome1556_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "OME1556_SECOND_DIR_LIVE_OK" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "chatcmpl_ome1556_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if (parsed.stream === true && url.pathname === "/v1/responses") {
          const completed = {
            id: "resp_ome1556_1",
            object: "response",
            status: "completed",
            model,
            output: [
              {
                id: "msg_ome1556_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "OME1556_SECOND_DIR_LIVE_OK" }]
              }
            ],
            usage: { input_tokens: 14, output_tokens: 6, total_tokens: 20 }
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "OME1556_SECOND_DIR_LIVE_OK" })}\n\n`);
          res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        if (url.pathname === "/v1/responses") {
          res.end(
            JSON.stringify({
              id: "resp_ome1556_1",
              object: "response",
              status: "completed",
              model,
              output: [
                {
                  id: "msg_ome1556_1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "OME1556_SECOND_DIR_LIVE_OK" }]
                }
              ],
              usage: { input_tokens: 14, output_tokens: 6, total_tokens: 20 }
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "chatcmpl_ome1556_1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "OME1556_SECOND_DIR_LIVE_OK" },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 }
          })
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `unexpected path ${url.pathname}` } }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(cleanHome, { recursive: true, force: true });
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  });

  it("persists the default backend during setup in dir A and uses it for plain omega chat in dir B without falling back to echo", async () => {
    const omegaHome = path.join(cleanHome, ".omega");
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: cleanHome,
      USERPROFILE: cleanHome,
      OMEGA_HOME: omegaHome,
      PATH: process.env.PATH,
      OPENAI_BASE_URL: baseUrl
    };

    // 1. Run `omega setup` in firstDir with a clean HOME (no OPENAI_API_KEY in env).
    const setupOut = capture();
    const answers = ["openai", STORED_KEY];
    const setupCode = await setupCommand([], {
      stdout: setupOut.stdout,
      env: baseEnv,
      store: new OmegaConnectStore({ dir: omegaHome }),
      workspaceRoot: firstDir,
      isTty: true,
      prompt: async () => answers.shift() ?? ""
    });
    expect(setupCode).toBe(0);
    expect(setupOut.text()).toContain("✓ Stored openai API key.");

    const configPath = path.join(omegaHome, "config.json");
    expect(existsSync(configPath)).toBe(true);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ backend: "openai" });

    // 2. Run plain `omega chat --json` (no --backend flag, no OPENAI_API_KEY env var) from a SECOND directory.
    const chatOut = capture();
    async function* promptStream(): AsyncIterable<string> {
      yield "Say OME1556_SECOND_DIR_LIVE_OK";
    }
    const chatCode = await chatCommand(["--json"], {
      workspace: secondDir,
      env: baseEnv,
      isTty: false,
      stdin: promptStream(),
      stdout: chatOut.stdout
    });

    expect(chatCode).toBe(0);
    expect(seenAuthHeaders).toContain(`Bearer ${STORED_KEY}`);
    expect(seenModels.length).toBeGreaterThan(0);

    const rawOut = chatOut.text().trim();
    const records = rawOut
      .split(/\r?\n/u)
      .filter((l) => l.trim().startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const turnRecord = records.find((r) => typeof r.turn === "number" && typeof r.content === "string");
    expect(turnRecord).toBeDefined();
    const content = String(turnRecord?.content ?? "");
    expect(content).toContain("OME1556_SECOND_DIR_LIVE_OK");
    expect(content).not.toMatch(/^Echo:/u);
    const setupNotice = records.find((r) => r.setupRequired === true);
    expect(setupNotice).toBeUndefined();
    expect(rawOut).not.toContain(STORED_KEY);
  }, 15_000);
});
