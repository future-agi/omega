import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMcpServerConfig } from "../config.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const rendered = vi.hoisted(() => ({ receipts: [] as string[] }));
vi.mock("./components/ReceiptBlock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/ReceiptBlock.js")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    ReceiptBlock: (props: Parameters<typeof actual.ReceiptBlock>[0]) => {
      rendered.receipts.push(props.text);
      return createElement(actual.ReceiptBlock, props);
    },
  };
});

const originalEnv = process.env;
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
const refusalText = "omega: a held credential value was refused earlier. Full-screen chat turns are blocked for the rest of this process, as are saves that need the full credential list. Restart Omega to clear this state.";
const addOutcome = "could not add MCP server. Server entry was not saved.";
const reconnectOutcome = "could not reconnect MCP servers. Saved server entries were not changed.";
let root: string;
let core: typeof import("@omega/core");
let registry: typeof import("../../connect/known-secret-values.js");
let config: typeof import("../config.js");
let controller: ChatTuiController | undefined;
let cleanupInk: (() => void) | undefined;
let ready = false;
let calls = 0;
class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate() { calls += 1; return { content: "ordinary answer" }; }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    calls += 1;
    yield { kind: "model.stream.completed", response: { content: "ordinary answer" } };
  }
}
function fill(): void {
  const prefix = synthetic();
  registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, i) => `${prefix}_${i}`));
}
async function configure(servers: readonly ChatMcpServerConfig[]): Promise<void> {
  const file = config.userChatConfigPath(process.env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
}
beforeEach(async () => {
  vi.resetModules();
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.readFile).mockImplementation(actualFs.readFile);
  root = await fs.mkdtemp(path.join(tmpdir(), "omega-nt03-outcome-r12-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  core = await import("@omega/core");
  registry = await import("../../connect/known-secret-values.js");
  config = await import("../config.js");
  vi.spyOn(core.McpStdioClient.prototype, "listTools").mockResolvedValue([]);
  vi.spyOn(core.McpHttpClient.prototype, "listTools").mockResolvedValue([]);
  ready = false; calls = 0; rendered.receipts.length = 0;
  await configure([]);
}, 60_000);
afterEach(async () => {
  cleanupInk?.(); cleanupInk = undefined;
  try { await controller?.shutdown?.(); } finally {
    controller = undefined;
    vi.restoreAllMocks();
    process.env = originalEnv;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});
async function create() {
  const sessions = await import("../session-store-v2.js");
  const workspaceRoot = path.join(root, "workspace");
  await fs.mkdir(workspaceRoot, { recursive: true });
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const file = path.join(root, "sessions.json");
  const store = new sessions.ChatSessionStoreV2(file, { notify: () => undefined });
  const { createLiveTuiController } = await import("./live-controller.js");
  controller = createLiveTuiController({
    io: { provider: new ReplyProvider(), memory: new core.InMemoryMemoryStore(), sessionStore: store, workspace: workspaceRoot, env: process.env },
    args: ["--model", "fixture", "--no-society-auto", "--session", "r12-live"], workspaceRoot,
  });
  return { live: controller, store, storeRoot: sessions.chatSessionStoreV2Root(file), workspaceRoot };
}

async function submitCommand(view: { stdin: { write: (text: string) => void }; lastFrame: () => string | undefined }, command: string, id: string): Promise<void> {
  const { COMPOSER_ALT_ENTER_MS } = await import("./terminal-input.js");
  view.stdin.write(command);
  await vi.waitFor(() => expect((view.lastFrame() ?? "").includes(command), `${id}: draft visible`).toBe(true));
  await new Promise<void>((resolve) => setImmediate(resolve));
  view.stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(!/run command/i.test(view.lastFrame() ?? ""), `${id}: menu dismissed`).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  view.stdin.write("\r");
}
function shownTextEquals(frame: string, expected: string): boolean {
  const exactReceipt = rendered.receipts.some((receipt) =>
    Buffer.from(receipt, "utf8").equals(Buffer.from(expected, "utf8"))
  );
  const expectedRows = expected.split("\n");
  const rows = frame.split("\n");
  const first = expectedRows[0] ?? "";
  const exactPaint = rows.some((row, index) => {
    if (!row.endsWith(first)) return false;
    const indent = row.slice(0, row.length - first.length);
    return /^ *$/.test(indent)
      && expectedRows.every((line, offset) => rows[index + offset] === indent + line);
  });
  return exactReceipt && exactPaint;
}
for (const kind of ["reconnect", "probe"] as const) {
  for (const marked of [true, false]) {
    const id = kind === "reconnect" ? marked ? "W02" : "C02" : marked ? "W01" : "C01";
    it(id, async () => {
      const { live, workspaceRoot } = await create();
      const start = live.start.bind(live);
      vi.spyOn(live, "start").mockImplementation((h) => start({ ...h,
        onStatus: (status) => { if (status.sessionReady) ready = true; h.onStatus(status); },
      }));
      const { ChatApp } = await import("./App.js");
      const { createElement } = await import("react");
      const { createTrackedInkRenderer } = await import("./ink-test-renderer.test-helper.js");
      const ink = createTrackedInkRenderer();
      cleanupInk = ink.cleanup;
      const status: TuiStatus = { model: "fixture", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
      const view = ink.render(createElement(ChatApp, { controller: live, initialStatus: status, columns: 240, workspaceRoot, env: process.env }));
      await vi.waitFor(() => expect(ready, `${id}: real controller ready`).toBe(true), { timeout: 30_000 });
      let rejected = false;
      let nominal = false;
      const mcp = live as ChatTuiController & Required<Pick<ChatTuiController, "reconnectMcp" | "probeAddMcpServer">>;
      if (marked) {
        fill();
        const needle = synthetic();
        if (kind === "reconnect") {
          await configure([{ name: "fixture", command: "never-spawned", enabled: false, env: { FI_API_KEY: needle } }]);
        } else {
          vi.mocked(core.McpStdioClient.prototype.listTools).mockImplementation(async () => {
            registry.registerHeldSecretValues([needle]);
            return [];
          });
        }
      }
      if (kind === "reconnect") {
        const reconnect = live.reconnectMcp!.bind(live);
        vi.spyOn(mcp, "reconnectMcp").mockImplementation(async (...args) => {
          try { if (!marked) throw new Error("fixture transport unavailable"); return await reconnect(...args); }
          catch (error) { rejected = true; nominal = core.isMcpCredentialAdmissionError(error); throw error; }
        });
      } else {
        const probe = live.probeAddMcpServer!.bind(live);
        vi.spyOn(mcp, "probeAddMcpServer").mockImplementation(async (...args) => {
          try { if (!marked) throw new Error("fixture transport unavailable"); return await probe(...args); }
          catch (error) { rejected = true; nominal = core.isMcpCredentialAdmissionError(error); throw error; }
        });
      }
      const command = kind === "reconnect" ? "/mcp reconnect fixture" : "/mcp add fixture never-spawned";
      await submitCommand(view, command, id);
      await vi.waitFor(() => expect(rejected, `${id}: refusal reaches real App catch`).toBe(true), { timeout: 30_000 });
      const { safeTuiError } = await import("./error-safety.js");
      const { screenFailure } = await import("./plain-screen.js");
      const ordinaryText = screenFailure(kind === "reconnect" ? safeTuiError("TUI-MCP-004", "MCP reconnect") : safeTuiError("TUI-MCP-003", "MCP probe"));
      const screen = () => view.lastFrame() ?? "";
      await vi.waitFor(() => expect(screen().includes(refusalText) || screen().includes(ordinaryText), `${id}: command response rendered`).toBe(true));
      expect(nominal === marked, `${id}: nominal cause preserved`).toBe(true);
      expect(registry.isHeldSecretAdmissionRefused() === marked, `${id}: real latch agrees with admission refusal`).toBe(true);
      const expected = marked
        ? [kind === "reconnect" ? reconnectOutcome : addOutcome, refusalText].join("\n")
        : ordinaryText;
      expect(shownTextEquals(screen(), expected), `${id}: exact command receipt bytes rendered`).toBe(true);
      expect.soft(calls === 0, `${id}: no later provider submit required`).toBe(true);
    }, 90_000);
  }
}
