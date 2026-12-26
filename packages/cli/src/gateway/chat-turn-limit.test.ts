/** What a person in a messenger reads when a message there ends at its number of steps. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatTurnRunner } from "./chat-turn.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-gateway-limit-"));
  await mkdir(path.join(root, "workspace"));
  await writeFile(path.join(root, "workspace", "a.txt"), "page\n");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** Reads one file after the other for the first message, and answers the second one at once. */
class ManyFiles implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  asked = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const isSecond = request.messages.some(
      (message) => message.role === "user" && message.content === "go on",
    );
    if (isSecond) return { content: "Now all is read." };
    if (request.toolChoice === "none" || this.asked >= 100)
      return { content: "I read a part of it." };
    this.asked += 1;
    return {
      content: "",
      toolCalls: [
        {
          id: `s${this.asked}`,
          name: "file_read",
          arguments: { path: "a.txt", offset: this.asked },
        },
      ],
    };
  }
}

it("says how many steps it did and what to write to go on, and only for that message", async () => {
  const workspace = path.join(root, "workspace");
  const env = {
    OMEGA_HOME: path.join(root, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_TUI_AUTO_COMPACT: "0",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
    OMEGA_CHAT_VERIFY: "0",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const provider = new ManyFiles();
  const runner = await createChatTurnRunner({
    args: ["--model", "fixture", "--no-society-auto", "--max-retries", "0", "--lean"],
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace,
      env,
      isTty: false,
      stdinIsTty: false,
    },
    workspaceRoot: workspace,
    sessionId: "limit",
  });
  const ask = (text: string) =>
    runner.runTurn({
      sessionKey: "telegram:42",
      text,
      source: { platform: "telegram", chatId: "42", userId: "42", chatType: "dm" },
    });
  const first = await ask("read all pages");
  expect(provider.asked).toBe(32);
  expect(first).toContain("I read a part of it.");
  expect(first).toContain(
    'I stopped after 32 steps, the most for one message here. Write "go on" and I go on.',
  );
  expect(await ask("go on")).toBe("Now all is read.");
  runner.stop();
}, 60_000);
