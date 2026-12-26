/** What the instructions say about a pause to confirm, in a bot and in the full-screen chat. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ToolDefinition,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatAgent, chatMemberBaseAgentSpec } from "../chat/agent-runtime.js";
import { resolveChatToolSurface } from "../chat/tool-surface.js";
import { createLiveTuiController } from "../chat/tui/live-controller.js";
import { createChatTurnRunner } from "./chat-turn.js";

const PAUSE =
  "Pause to confirm only for decisions that are the user's to make or are hard to reverse: destructive or " +
  "irreversible changes, spending, sending/posting to the outside world, or a genuine ambiguity where a wrong " +
  "guess would waste real work. For everything routine and reversible, proceed and report what you did.";
const DECIDED = "What the user orders in their own words is decided";
const ASKED = "Look into notes.txt and tell me what the shop needs for Monday.";

let root: string;
let workspace: string;
let env: Record<string, string>;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-gateway-pause-"));
  workspace = path.join(root, "workspace");
  await mkdir(workspace);
  env = {
    OMEGA_HOME: path.join(root, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_TUI_AUTO_COMPACT: "0",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

function recording() {
  const requests: ModelRequest[] = [];
  const provider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request: ModelRequest) => {
      if (request.tools.length > 0) requests.push(request);
      return { content: "All right." };
    },
  } as unknown as ModelProvider;
  const io = {
    ...{ provider, workspace, env, memory: new InMemoryMemoryStore() },
    ...{ sessionStore: new InMemoryDurableRunStore(), isTty: false, stdinIsTty: false },
  };
  return { io, sent: () => JSON.stringify(requests.map(({ messages }) => messages)) };
}
const asJson = (text: string): string => JSON.stringify(text).slice(1, -1);

it("a bot is told to pause and confirm in words, the full screen that an order is decided", async () => {
  const args = ["--model", "fixture", "--no-society-auto", "--max-retries", "0"];
  const bot = recording();
  const runner = await createChatTurnRunner({
    ...{ args, io: bot.io, workspaceRoot: workspace, sessionId: "bot" },
  });
  const source = { platform: "telegram", chatId: "43", userId: "43", chatType: "dm" } as never;
  await runner.runTurn({ sessionKey: "telegram:43", text: ASKED, source });
  runner.stop();
  expect(bot.sent()).toContain(asJson(PAUSE));
  expect(bot.sent()).not.toContain(DECIDED);
  expect(bot.sent()).not.toContain("that question comes by itself");

  const screen = recording();
  const chat = createLiveTuiController({
    io: screen.io,
    args: [...args, "--session", "own", "--no-onboarding"],
    workspaceRoot: workspace,
  });
  const nothing = () => undefined;
  await chat.start({
    ...{ onStatus: nothing, onMessage: nothing, onStreamDelta: nothing, onStreamEnd: nothing },
    ...{ onTool: nothing, onThinking: nothing, onModelOptions: nothing, onExit: nothing },
    onApproval: ({ id }) => chat.resolveApproval(id, "deny"),
  });
  chat.submit(ASKED);
  await vi.waitFor(() => expect(screen.sent()).toContain(DECIDED), { timeout: 20_000 });
  expect(screen.sent()).not.toContain("Pause to confirm only");
  await chat.shutdown?.();
}, 60_000);

it.each([{}, { OMEGA_CHAT_TOOL_SURFACE: "full" }])(
  "the same holds for a helper, and for the chat's whole list of tools: %j",
  (own) => {
    const tools = ["file_read", "shell", "browser_open", "tool_search"].map(
      (name) => ({ name, description: name }) as ToolDefinition,
    );
    const told = (asksInWords: boolean): readonly string[] => {
      const toolSurface = resolveChatToolSurface({
        ...{ env: own, tools, personAtTerminal: true, asksInWords },
      });
      const { spec } = chatAgent("m", tools, undefined, { cwd: workspace, toolSurface });
      return [spec.instructions, chatMemberBaseAgentSpec(spec, tools).instructions];
    };
    for (const text of told(true)) {
      expect(text).toContain(PAUSE);
      expect(text).not.toContain(DECIDED);
    }
    for (const text of told(false)) {
      expect(text).toContain(DECIDED);
      expect(text).not.toContain("Pause to confirm only");
    }
  },
);
