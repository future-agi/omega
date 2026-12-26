// A chat of another folder gets the terminal only when nothing of this one runs any more. Real controller, real process.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { takeChatRelaunch } from "../chat-relaunch.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createForkedSession, openChatSessionStore } from "../session-controls.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/** "serve" starts a command in the background, which goes on until it is ended; "slowly" takes its time to answer. */
class Model implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private respond(request: ModelRequest): ModelResponse {
    const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
    const isDone = request.messages.slice(asked + 1).some(({ role }) => role === "tool");
    if (/^serve/u.test(String(request.messages[asked]?.content)) && !isDone)
      return {
        content: "",
        toolCalls: [
          {
            id: "serve",
            name: "shell",
            arguments: {
              command: `while true; do echo ${MARK} > beat.txt; sleep 1; done`,
              background: true,
            },
          },
        ],
      };
    return { content: request.agent.id.includes("skeptic") ? "VERDICT: CORRECT" : "an answer" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (/slowly/u.test(String(request.messages.at(-1)?.content)))
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    const response = this.respond(request);
    yield { kind: "model.stream.delta", content: response.content };
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

let parent: string;
let [here, there] = ["", ""];
beforeEach(() => {
  parent = realpathSync(mkdtempSync(path.join(tmpdir(), "open-other-")));
  [here, there] = [path.join(parent, "here"), path.join(parent, "there")];
  mkdirSync(here);
  mkdirSync(there);
  vi.stubEnv("HOME", parent);
  vi.stubEnv("OMEGA_HOME", path.join(parent, "home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(parent, "brain"));
  takeChatRelaunch();
});
afterEach(() => {
  vi.unstubAllEnvs();
  takeChatRelaunch();
  rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** Its commands stand in the list of processes with this word. One that is only stopped stands there too. */
const MARK = `beat-${process.pid}-${Date.now()}`;
const runs = (): boolean =>
  execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).includes(MARK);

async function open() {
  for (const workspaceRoot of [here, there])
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test" });
  const agent = { id: "omega-chat", name: "Omega", model: "stand-in", instructions: "" };
  await createForkedSession(
    openChatSessionStore([], there),
    agent,
    "chat-there",
    "there",
    [
      { role: "user", content: "the other one" },
      { role: "assistant", content: "yes" },
    ],
    "",
    undefined,
    undefined,
  );
  const live = createLiveTuiController({
    io: { provider: new Model(), memory: new InMemoryMemoryStore(), workspace: here },
    args: ["--model", "fixture"],
    workspaceRoot: here,
  });
  let settled = 0;
  const said: string[] = [];
  await live.start({
    onMessage: (message: TuiMessage) => said.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next: Partial<TuiStatus>) => {
      if (next.busy === false && next.settledTurn === true) settled += 1;
    },
    onApproval: (request: TuiApprovalRequest) => live.resolveApproval(request.id, "once"),
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => said.push("EXIT"),
  } as unknown as TuiEventHandlers);
  live.setWorkflowMode?.("direct");
  const send = async (text: string) => {
    const before = settled;
    live.submit(text);
    await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
  };
  const [chat] = await live.listOtherFolderChats!();
  return { live, send, said, chat: chat! };
}

it.skipIf(process.platform === "win32")(
  "ends a command in the background before it leaves",
  async () => {
    const { live, send, said, chat } = await open();
    try {
      expect(chat).toMatchObject({ firstMessage: "the other one", folderName: "there" });
      await send("serve it");
      await vi.waitFor(() => expect(existsSync(path.join(here, "beat.txt"))).toBe(true), {
        timeout: 10_000,
      });
      expect(runs()).toBe(true);
      expect(await live.openOtherFolderChat!(chat)).toBeUndefined();
      expect(runs()).toBe(false);
      expect(said).toContain("Ending what still runs here…");
      expect(takeChatRelaunch()).toMatchObject({
        cwd: there,
        args: ["--no-onboarding", "--session", chat.id],
      });
    } finally {
      await live.stop();
    }
  },
  60_000,
);

it("stays while an answer runs, and says so", async () => {
  const { live, send, chat } = await open();
  try {
    const answer = send("slowly please");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await live.openOtherFolderChat!(chat)).toBe(
      "Omega still works here. Stop it with Esc, or wait, then open the other chat.",
    );
    expect(takeChatRelaunch()).toBeUndefined();
    await answer;
    expect(await live.openOtherFolderChat!(chat)).toBeUndefined();
    expect(takeChatRelaunch()?.cwd).toBe(there);
  } finally {
    await live.stop();
  }
}, 60_000);
