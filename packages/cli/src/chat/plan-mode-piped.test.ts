import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_PLAN_CONTEXT_MARKER } from "./plan-file.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});
async function* lines(...values: readonly string[]): AsyncIterable<string> {
  yield* values;
}

/** Runs line mode; returns the messages of each request of the chat and the plan files it left behind. */
async function chat(
  args: readonly string[],
  io: { stdin?: AsyncIterable<string>; stdinIsTty: boolean; isTty?: boolean },
  userConfig: object = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-plan-pipe-"));
  roots.push(root);
  const [home, workspace] = [path.join(root, "home"), path.join(root, "ws")];
  mkdirSync(home);
  mkdirSync(workspace);
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ chat: userConfig }));
  vi.stubEnv("OMEGA_HOME", home);
  const sent: string[] = [];
  const generate = async (request: ModelRequest) => {
    if (request.agent.id === "omega-chat") sent.push(JSON.stringify(request.messages));
    return { content: "Add it in two steps." };
  };
  const provider: ModelProvider = { id: "fixture", supports: ["text"], generate };
  const code = await chatCommand(["--backend", "openai", "--model", "fixture", ...args], {
    stdout: { write: () => true },
    isTty: false,
    ...io,
    env: { PATH: process.env.PATH, HOME: root, OMEGA_HOME: home, OMEGA_NO_UPDATE_CHECK: "1" },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider,
  });
  const plans = path.join(workspace, ".omega", "plans");
  return { code, sent, plans: existsSync(plans) ? readdirSync(plans) : [] };
}
const typed = () => lines("/mode plan", "how would you add a cache", "and tests", "/exit");

describe("an answer in plan mode", { timeout: 60_000 }, () => {
  it("is not kept or sent again when the input is a pipe", async () => {
    const { code, sent, plans } = await chat([], { stdin: typed(), stdinIsTty: false });
    expect(code).toBe(0);
    expect(sent).toHaveLength(2);
    expect(sent.join("\n")).not.toContain(CHAT_PLAN_CONTEXT_MARKER);
    expect(plans).toEqual([]);
  });
  it("is not kept for a prompt argument when the config sets plan mode", async () => {
    const { sent, plans } = await chat(
      ["-p", "how would you add a cache"],
      { stdinIsTty: true },
      { permissionMode: "plan" },
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(plans).toEqual([]);
  });
  it("is kept as the session's plan when a person types", async () => {
    const io = { stdin: typed(), stdinIsTty: true, isTty: true };
    const { sent, plans } = await chat(["--no-tui"], io);
    expect(sent[1]).toContain(CHAT_PLAN_CONTEXT_MARKER);
    expect(plans).toHaveLength(1);
  });
  it("is not kept when the output goes to a file", async () => {
    const { sent, plans } = await chat([], { stdin: typed(), stdinIsTty: true });
    expect(sent).toHaveLength(2);
    expect(plans).toEqual([]);
  });
});
