/** A bot whose chat may not start, here in local-only mode with a remote model, answers at once and sends nothing out. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatTurnRunner } from "./chat-turn.js";
import { GATEWAY_NOT_STARTED } from "./gateway-turn-policy.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-gateway-not-started-"));
  await mkdir(path.join(root, "workspace"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

it("answers each message at once and gives the reason to the terminal only", async () => {
  const workspace = path.join(root, "workspace");
  const env = {
    HOME: root,
    OMEGA_HOME: path.join(root, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_NO_SLEEP_INHIBITOR: "1",
    OMEGA_LOCAL_ONLY: "1",
    ANTHROPIC_API_KEY: "key-of-the-test",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const asked: string[] = [];
  const failed: string[] = [];
  const runner = await createChatTurnRunner({
    args: ["--backend", "anthropic", "--model", "claude-haiku-4-5", "--no-society-auto"],
    io: {
      workspace,
      env,
      stdout: { write: () => true },
      stderr: { write: () => true },
      fetch: async (url) => {
        asked.push(String(url));
        throw new Error("nothing may be asked");
      },
    },
    workspaceRoot: workspace,
    sessionId: "gateway-telegram-42",
    onFailedTurn: (text) => failed.push(text),
  });
  const source = { platform: "telegram", chatId: "42", userId: "42", chatType: "dm" } as const;
  try {
    for (const text of ["hello", "and again"])
      expect(await runner.runTurn({ sessionKey: "42", text, source })).toBe(GATEWAY_NOT_STARTED);
  } finally {
    runner.stop();
  }
  expect(failed).toHaveLength(2);
  for (const reason of failed) {
    expect(reason).toContain("local-only mode is on (OMEGA_LOCAL_ONLY). Nothing was sent.");
  }
  expect(asked.filter((url) => url.includes("messages"))).toEqual([]);
}, 30_000);
