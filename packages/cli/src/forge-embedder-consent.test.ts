/**
 * Ruling 578.2 (FORGE-EMBED-CONSENT): the CLI tool forges embed with a model only under OMEGA_SEMANTIC_RECALL=1.
 *
 * `omega code-worker` builds its forge by default, and `omega chat --forge-tools` builds one on request. Each forge
 * keeps a skill library that embeds forged-tool descriptions and each new gap. Before, both built that embedder with
 * `resolveDefaultEmbedder` WITHOUT the opt-in, so an absolute service-account path and a project (often set for other
 * tools) made the forge send that text to Vertex AI and bill the project, with no notice: a key alone was taken as
 * consent. Now the forge embeds with a model only under the opt-in every other CLI embedder has; otherwise it keeps
 * core's built-in character embedder and dials nothing. With the opt-in, the choice and its one stderr line are
 * unchanged. With the opt-in and no usable provider, the forge says so on its stderr and stays on the character
 * embedder.
 *
 * The proof is a dial guard: `fetch` (which the Vertex token source and embedder capture when they are built, so the
 * guard is installed first) and `net.Socket.prototype.connect` record every attempt, and the no-consent cases assert
 * both lists are empty. The consent case shows the guard sees a real embedder's traffic. Credentials are synthetic: a
 * service-account file with a key generated here, a token URI on an `.invalid` host, a made-up project and a dummy
 * OpenAI key. Nothing leaves the process: every dial is refused or answered in-process.
 *
 * At bd8c67c539 (before the gate) the no-consent cases and the no-provider case fail (the forge dials the token URI;
 * no line is written), and the consent case passes (today's behaviour, kept).
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  VersionedFileForgedToolStore,
  makeForgedToolRecord,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand
} from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createChatOmegaRuntime } from "./chat/omega-runtime.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { buildCodeWorkerToolForge } from "./code-worker-tool-forge.js";

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-forge-consent-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic credentials: never a real key, and an `.invalid` token host.
// ---------------------------------------------------------------------------------------------------------------

const { privateKey: DUMMY_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});
const PROJECT = "forge-consent-fake-project";
const TOKEN_URI = "https://oauth2.forge-consent-test.invalid/token";
const PREDICT_URL =
  `https://us-central1-aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/us-central1/publishers/google/models/text-embedding-004:predict`;
const FAKE_TOKEN = "fake-forge-consent-token";

function serviceAccountFile(fields: Record<string, unknown> = { project_id: PROJECT }): string {
  const path = join(scratch(), "dummy-service-account.json");
  writeFileSync(
    path,
    JSON.stringify({ type: "service_account", client_email: "forge-consent-test@example.invalid", private_key: DUMMY_PEM, token_uri: TOKEN_URI, ...fields })
  );
  return path;
}

// ---------------------------------------------------------------------------------------------------------------
// The dial guard.
// ---------------------------------------------------------------------------------------------------------------

interface Dial {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

let dials: Dial[] = [];
let socketDials: string[] = [];

function parseBody(body: unknown): unknown {
  if (typeof body !== "string") return body === undefined || body === null ? undefined : "<non-string body>";
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

/** Where a socket was asked to connect, for the failure message; never throws. */
function describeConnect(args: readonly unknown[]): string {
  try {
    return JSON.stringify(args[0] ?? null) ?? String(args[0]);
  } catch {
    return String(args[0]);
  }
}

/**
 * Records every fetch and socket connect, once per test. With no `respond`, a fetch is refused; a socket is always
 * torn down on the next tick (never a throw inside `connect`). `resetDials` empties both lists between cases.
 */
function installDialGuard(respond?: (url: string, init: RequestInit | undefined) => Response): void {
  resetDials();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    dials.push({ method: init?.method ?? "GET", url, authorization: new Headers(init?.headers).get("authorization"), body: parseBody(init?.body) });
    if (respond === undefined) throw new Error(`forge-embedder-consent test: dial refused (${url})`);
    return respond(url, init);
  });
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]): net.Socket {
    socketDials.push(describeConnect(args));
    process.nextTick(() => this.destroy(new Error("forge-embedder-consent test: socket dial refused")));
    return this;
  } as never);
}

function resetDials(): void {
  dials = [];
  socketDials = [];
}

/** An in-process Vertex AI: a token for the dummy key, 768 numbers per text. */
function fakeVertex(url: string, init: RequestInit | undefined): Response {
  if (url === TOKEN_URI) return Response.json({ access_token: FAKE_TOKEN, expires_in: 3600 });
  if (url === PREDICT_URL) {
    const body = JSON.parse(String(init?.body)) as { instances: unknown[] };
    return Response.json({ predictions: body.instances.map(() => ({ embeddings: { values: new Array<number>(768).fill(0.01) } })) });
  }
  return new Response("not found", { status: 404 });
}

let processStderr: string[] = [];
function captureProcessStderr(): void {
  processStderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    processStderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
}
const embeddingLines = (): string[] => processStderr.filter((line) => line.includes("embedding text with"));

// ---------------------------------------------------------------------------------------------------------------
// A stored tool (so the forge's library is seeded and a gap is retrieved against it) and a code writer.
// ---------------------------------------------------------------------------------------------------------------

const SEEDED_DESCRIPTION = "Counts the words in input.text.";
const SEEDED_PROMPT_LINE = `1. word_count: ${SEEDED_DESCRIPTION}`;
const CAPABILITY = "add two numbers";
const REASON = "no adder tool";

function storeWithOneTool(): string {
  const storePath = join(scratch(), "forged-tools.json");
  new VersionedFileForgedToolStore(storePath).save([
    makeForgedToolRecord({
      name: "word_count",
      description: SEEDED_DESCRIPTION,
      inputSchemaProperties: { text: { type: "string" } },
      code: "function word_count(input) { return String(input.text ?? '').split(/\\s+/).filter(Boolean).length; }"
    })
  ]);
  return storePath;
}

const messagesText = (request: ModelRequest): string =>
  (request.messages as readonly Message[]).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
const isCodegenRequest = (request: ModelRequest): boolean => messagesText(request).includes("tool-forging codegen engine");

/** The forge's code writer: records each prompt and answers with nothing it can use, so the forge stops after one. */
function codeWriter(): { readonly provider: ModelProvider; readonly prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    provider: {
      id: "scripted",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        prompts.push(messagesText(request));
        return { content: "Sorry, I can't write that tool." };
      }
    }
  };
}

const writerAgent: AgentSpec = { id: "forge-consent-writer", name: "W", instructions: "Do the task.", model: "scripted" };

/** Builds the code-worker's forge as `runCodeWorkerChatRuntime` does, seeded from a store, and forges once. */
async function forgeOnce(env: Record<string, string | undefined>) {
  const writer = codeWriter();
  const forgeStderr: string[] = [];
  const { forge } = buildCodeWorkerToolForge({
    args: ["--forged-tool-store", storeWithOneTool()],
    env,
    provider: writer.provider,
    agent: writerAgent,
    mindDir: undefined,
    stderr: { write: (text: string) => forgeStderr.push(text) }
  });
  const result = await forge.forge({ capability: CAPABILITY, reason: REASON, turn: 1 });
  return { result, prompts: writer.prompts, forgeStderr };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("omega code-worker's forge (on by default): a key alone is not consent to embed", () => {
  beforeEach(() => captureProcessStderr());

  it("with a service account, a project and an OpenAI key, but no OMEGA_SEMANTIC_RECALL=1, the forge seeds, retrieves and forges with zero dials", async () => {
    installDialGuard();
    for (const optIn of [undefined, "", "0", "true", "yes"]) {
      for (const keyVariable of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) {
        resetDials();
        const label = `OMEGA_SEMANTIC_RECALL=${String(optIn)}, ${keyVariable}`;
        const env = {
          ...(optIn !== undefined ? { OMEGA_SEMANTIC_RECALL: optIn } : {}),
          [keyVariable]: serviceAccountFile(),
          GOOGLE_CLOUD_PROJECT: PROJECT,
          OPENAI_API_KEY: "sk-forge-consent-dummy"
        };
        const { result, prompts, forgeStderr } = await forgeOnce(env);
        // The forge ran: the stored tool was seeded and retrieved for the gap (by the character embedder) and the
        // code writer was asked once, with that tool in its prompt.
        expect(result.adopted, label).toBe(false);
        expect(prompts, label).toHaveLength(1);
        expect(prompts[0], label).toContain(SEEDED_PROMPT_LINE);
        expect(dials, label).toEqual([]);
        expect(socketDials, label).toEqual([]);
        expect(forgeStderr, label).toEqual([]);
      }
    }
    expect(embeddingLines()).toEqual([]);
  }, 120_000);

  it("with OMEGA_SEMANTIC_RECALL=1 and the same key, the forge embeds as memory recall does: the expected Vertex AI requests, one stderr line", async () => {
    installDialGuard(fakeVertex);
    const env = { OMEGA_SEMANTIC_RECALL: "1", GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile(), GOOGLE_CLOUD_PROJECT: PROJECT };
    const { prompts, forgeStderr } = await forgeOnce(env);
    // One token for the dummy key, the stored tool's description (seeding), then the gap (retrieval).
    expect(dials.map((dial) => [dial.method, dial.url])).toEqual([
      ["POST", TOKEN_URI],
      ["POST", PREDICT_URL],
      ["POST", PREDICT_URL]
    ]);
    expect(dials[1]?.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(dials[1]?.body).toEqual({ instances: [{ content: SEEDED_DESCRIPTION }] });
    expect(dials[2]?.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(dials[2]?.body).toEqual({ instances: [{ content: `${CAPABILITY} ${REASON}` }] });
    expect(socketDials).toEqual([]);
    expect(embeddingLines()).toEqual([
      "omega: memory recall is embedding text with Vertex text-embedding-004 (us-central1) using GOOGLE_APPLICATION_CREDENTIALS; " +
        `this bills Google Cloud project "${PROJECT}". To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1.\n`
    ]);
    expect(forgeStderr).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(SEEDED_PROMPT_LINE);
  }, 60_000);

  it("with OMEGA_SEMANTIC_RECALL=1 and no usable provider, the forge says so on its stderr, keeps its character embedder and dials nothing", async () => {
    const noProvider =
      "omega: OMEGA_SEMANTIC_RECALL=1 is set, but no embedding provider's keys are set and usable, so the tool forge " +
      "finds earlier forged tools by spelling with its built-in character embedder and sends no text.\n";
    const cases: [string, Record<string, string>][] = [
      ["no key at all", {}],
      ["a relative key path", { GOOGLE_APPLICATION_CREDENTIALS: "dummy-service-account.json", GOOGLE_CLOUD_PROJECT: PROJECT }],
      ["a key path with no file", { GOOGLE_APPLICATION_CREDENTIALS: join(scratch(), "missing.json"), GOOGLE_CLOUD_PROJECT: PROJECT }],
      ["a key with no project", { GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile({}) }],
      ["a named provider without its settings", { OMEGA_EMBEDDER: "azure" }]
    ];
    installDialGuard();
    for (const [label, keys] of cases) {
      resetDials();
      const { result, prompts, forgeStderr } = await forgeOnce({ OMEGA_SEMANTIC_RECALL: "1", ...keys });
      expect(forgeStderr, label).toEqual([noProvider]);
      expect(result.adopted, label).toBe(false);
      expect(prompts, label).toHaveLength(1);
      expect(prompts[0], label).toContain(SEEDED_PROMPT_LINE);
      expect(dials, label).toEqual([]);
      expect(socketDials, label).toEqual([]);
    }
    expect(embeddingLines()).toEqual([]);
  }, 120_000);

  it("OMEGA_OFFLINE=1 with the opt-in and a key: no embedder, no dial, and nothing to report", async () => {
    installDialGuard();
    const { prompts, forgeStderr } = await forgeOnce({
      OMEGA_SEMANTIC_RECALL: "1",
      OMEGA_OFFLINE: "1",
      GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile(),
      GOOGLE_CLOUD_PROJECT: PROJECT
    });
    expect(prompts[0]).toContain(SEEDED_PROMPT_LINE);
    expect(dials).toEqual([]);
    expect(socketDials).toEqual([]);
    expect(forgeStderr).toEqual([]);
    expect(embeddingLines()).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// The same, through `runCodeWorkerChatRuntime` (the forge organ on by default) and `omega chat --forge-tools`.
// ---------------------------------------------------------------------------------------------------------------

/** Records commands; nothing runs and nothing leaves the process. */
class RecordingSandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly commands: SandboxRunCommand[] = [];
  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }
  async readFile(): Promise<string> { return ""; }
  async writeFile(): Promise<void> {}
  async listFiles(): Promise<string[]> { return []; }
  async beginExecutedVerificationAttempt() {
    return { sandbox: new RecordingSandbox(), workspaceRoot: "/workspace", dispose: async () => {} };
  }
}

/** Calls forge_tool, then answers. A codegen request gets an unusable reply; organ side requests get a benign one. */
class ForgeThenAnswerProvider implements ModelProvider {
  readonly id = "cw-forge-consent";
  readonly supports = ["text"] as const;
  readonly offered: string[][] = [];
  readonly codegenPrompts: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = messagesText(request);
    if (request.tools.length === 0 || request.toolChoice === "none") {
      if (text.includes("verification-contract extractor")) return { content: '{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}' };
      if (text.includes("ADVERSARIAL VERIFIER") || request.agent.id === "harness-skeptic") return { content: "VERDICT: CORRECT" };
      if (isCodegenRequest(request)) {
        this.codegenPrompts.push(text);
        return { content: "Sorry, I can't write that tool." };
      }
      return { content: request.toolChoice === "none" ? "done" : "{}" };
    }
    this.offered.push(request.tools.map((tool) => String(tool.name)).sort());
    const tools = (request.messages as readonly Message[]).filter((m) => m.role === "tool");
    if (tools.length === 0) return { content: "", toolCalls: [{ id: "forge-1", name: "forge_tool", arguments: { capability: CAPABILITY, reason: REASON } }] };
    return { content: "done" };
  }
}

const ORGANS_OFF = ["adversarial-verify", "context-rot", "curiosity", "deep-context", "embodiment", "memory", "pressure", "spend", "tool-skill"].map((organ) => `--no-${organ}`);

describe("the forge as the CLI builds it: credentials in the environment, no opt-in, zero dials", () => {
  beforeEach(() => captureProcessStderr());

  it("omega code-worker chat (forge on by default) with GOOGLE_APPLICATION_CREDENTIALS and a project: forge_tool runs, nothing is dialled", async () => {
    // The worker's forge reads process.env. A dummy key and a project, and nothing that would keep it offline.
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", serviceAccountFile());
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", PROJECT);
    for (const name of ["OMEGA_OFFLINE", "OMEGA_SEMANTIC_RECALL", "OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "OMEGA_CODE_WORKER_MIND_DIR", "OMEGA_FORGED_TOOL_STORE", "OMEGA_FORGE_GOVERNED", "OMEGA_EMBEDDER"]) {
      vi.stubEnv(name, "");
    }
    installDialGuard();
    const home = scratch();
    const workspace = scratch();
    // The operator trusted this workspace: in an undecided directory the worker builds no forge.
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
    const provider = new ForgeThenAnswerProvider();
    const agent: AgentSpec = { id: "omega-code-worker", name: "Omega Code Worker", instructions: "Use terminal tools.", model: provider.id, tools: ["terminal.read_file", "terminal.exec"] };
    await runCodeWorkerChatRuntime({
      args: [...ORGANS_OFF, "--forged-tool-store", storeWithOneTool()],
      task: "Add 2 and 3 with a tool.",
      sandboxRoot: workspace,
      provider,
      agent,
      env: { ...process.env, OMEGA_HOME: home },
      sandboxFactory: () => new RecordingSandbox(),
      sandboxKind: "local"
    });
    expect(provider.offered[0]).toContain("forge_tool");
    expect(provider.codegenPrompts).toHaveLength(1);
    expect(provider.codegenPrompts[0]).toContain(SEEDED_PROMPT_LINE);
    expect(dials).toEqual([]);
    expect(socketDials).toEqual([]);
    expect(embeddingLines()).toEqual([]);
  }, 120_000);

  it("omega code-worker chat in an undecided directory with the same credentials: no forge is built, forge_tool is not offered, nothing is dialled", async () => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", serviceAccountFile());
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", PROJECT);
    for (const name of ["OMEGA_OFFLINE", "OMEGA_SEMANTIC_RECALL", "OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "OMEGA_CODE_WORKER_MIND_DIR", "OMEGA_FORGED_TOOL_STORE", "OMEGA_FORGE_GOVERNED", "OMEGA_EMBEDDER"]) {
      vi.stubEnv(name, "");
    }
    installDialGuard();
    const home = scratch();
    const workspace = scratch();
    const provider = new ForgeThenAnswerProvider();
    const agent: AgentSpec = { id: "omega-code-worker", name: "Omega Code Worker", instructions: "Use terminal tools.", model: provider.id, tools: ["terminal.read_file", "terminal.exec"] };
    await runCodeWorkerChatRuntime({
      args: [...ORGANS_OFF, "--forged-tool-store", storeWithOneTool()],
      task: "Add 2 and 3 with a tool.",
      sandboxRoot: workspace,
      provider,
      agent,
      env: { ...process.env, OMEGA_HOME: home },
      sandboxFactory: () => new RecordingSandbox(),
      sandboxKind: "local"
    });
    expect(provider.offered[0]).not.toContain("forge_tool");
    expect(provider.codegenPrompts).toEqual([]);
    expect(processStderr.join("")).toContain("the tool forge is off");
    expect(dials).toEqual([]);
    expect(socketDials).toEqual([]);
    expect(embeddingLines()).toEqual([]);
  }, 120_000);

  it("omega chat --forge-tools with a key in its environment and no opt-in: a tool is forged and adopted, nothing is dialled", async () => {
    installDialGuard();
    const wellFormed = JSON.stringify({
      code: "function add_numbers(input) { return input.a + input.b; }",
      description: "Adds two numbers.",
      tests: [{ name: "adds", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 }],
      inputSchema: { a: { type: "number" }, b: { type: "number" } }
    });
    const writer: ModelProvider = {
      id: "chat-writer",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        return { content: isCodegenRequest(request) ? wellFormed : "ok" };
      }
    };
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: ["--forge-tools"],
      provider: writer,
      model: writer.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool: () => ({ approved: true }),
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      // The process's environment with a dummy key and a project, and nothing that would keep the forge offline or
      // let an ambient key path win over the dummy one.
      io: {
        env: {
          ...process.env,
          GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile(),
          GOOGLE_CLOUD_PROJECT: PROJECT,
          OMEGA_VERTEX_CREDS: "",
          OMEGA_VERTEX_SA: "",
          OMEGA_SEMANTIC_RECALL: "",
          OMEGA_OFFLINE: "",
          OMEGA_EMBEDDER: ""
        }
      }
    });
    const forgeTool = runtime.app.runtime.tools.get("forge_tool");
    expect(forgeTool).toBeDefined();
    // Adopting a tool appends it to the forge's library, which embeds its description.
    const out = (await forgeTool!.execute({ capability: "add_numbers", reason: "need math" }, {} as never)) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, adopted: true });
    expect(dials).toEqual([]);
    expect(socketDials).toEqual([]);
    expect(embeddingLines()).toEqual([]);
  }, 60_000);
});
