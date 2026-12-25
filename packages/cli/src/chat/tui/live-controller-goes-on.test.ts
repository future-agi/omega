/**
 * "go on" after a turn that ended without an answer, because the provider gave up, the person pressed Esc or the process
 * ended: the model hears which tools had run, in the same chat and in the same chat opened again, so it does not run them
 * twice.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  ModelProviderHttpError,
  type ModelRequest,
  type ToolCall,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../../chat-command.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const RAN = '- file_read {"path":"notes.txt"}: finished';
const limited = () =>
  new ModelProviderHttpError("Model provider fixture failed: 429 Rate limit reached", 429);
const folders: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** A project, and a model that reads a file, is then refused, and answers whoever says "go on". */
async function world() {
  const workspace = await mkdtemp(path.join(tmpdir(), "omega-goes-on-"));
  folders.push(workspace);
  execFileSync("git", ["-C", workspace, "init", "--quiet"]);
  await writeFile(path.join(workspace, "notes.txt"), "read once");
  const env = {
    HOME: workspace,
    OMEGA_HOME: path.join(workspace, ".omega"),
    OMEGA_BRAIN_DIR: path.join(workspace, "brain"),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const requests: ModelRequest[] = [];
  const goesOn = (request: ModelRequest): boolean =>
    JSON.stringify(
      request.messages.filter((message) => message.role === "user").at(-1)?.content,
    ).includes("go on");
  const provider = functionModel({
    id: "fixture",
    stream: true,
    respond(request) {
      requests.push(request);
      if (goesOn(request)) return "All done.";
      if (requests.length > 1) return limited();
      return {
        toolCalls: [
          { id: "read-1", name: "file_read" as ToolCall["name"], arguments: { path: "notes.txt" } },
        ],
      };
    },
  });
  /** What "go on" was sent with. A chat that stands for a lost one goes on asking, so it need not be the last request. */
  const sent = (): string =>
    requests
      .filter(goesOn)
      .at(-1)!
      .messages.map((message) => String(message.content))
      .join("\n");
  return { workspace, env, provider, requests, sent };
}

async function fullScreen(at: Awaited<ReturnType<typeof world>>, args: readonly string[]) {
  const statuses: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: {
      provider: at.provider,
      memory: new InMemoryMemoryStore(),
      workspace: at.workspace,
      env: at.env,
    },
    args: [
      "--model",
      "fixture",
      "--dangerously-allow-all-tools",
      "--no-society-auto",
      "--session",
      "s1",
      ...args,
    ],
    workspaceRoot: at.workspace,
  });
  const nothing = () => {};
  const handlers: TuiEventHandlers = {
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (status) => void statuses.push(status),
    onApproval: (request) => controller.resolveApproval(request.id, "once"),
    onModelOptions: nothing,
    onExit: nothing,
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  const ask = async (text: string, until: () => boolean): Promise<void> => {
    statuses.length = 0;
    controller.submit(text);
    await vi.waitFor(() => expect(until()).toBe(true), { timeout: 20_000 });
  };
  const settled = () =>
    statuses.some((status) => status.busy === false && status.settledTurn === true);
  const waits = () =>
    statuses.some((status) => status.statusLabel?.includes("asks for a pause") === true);
  return {
    controller,
    ask,
    settled,
    waits,
    close: () => controller.shutdown?.() ?? Promise.resolve(controller.stop()),
  };
}

describe("the next message after a turn without an answer", () => {
  it("says in the full screen what had run when the provider gave up", async () => {
    const at = await world();
    const chat = await fullScreen(at, ["--max-retries", "0"]);
    try {
      await chat.ask("read notes.txt", chat.settled);
      await chat.ask("go on", chat.settled);
      expect(at.sent()).toContain(RAN);
      expect(at.sent().split(RAN)).toHaveLength(2);
    } finally {
      await chat.close();
    }
  }, 60_000);

  it("says it after Esc during the wait for a rate limit, and in the chat opened again", async () => {
    const at = await world();
    const chat = await fullScreen(at, []);
    try {
      await chat.ask("read notes.txt", chat.waits);
      const before = at.requests.length;
      chat.controller.interrupt();
      await chat.ask("go on", chat.settled);
      expect(at.requests).toHaveLength(before + 1);
      expect(at.sent()).toContain("[the user stopped this turn before it was answered]");
      expect(at.sent()).toContain(RAN);
    } finally {
      await chat.close();
    }
    const again = await fullScreen(at, []);
    try {
      await again.ask("go on, please", again.settled);
      expect(at.sent()).toContain(RAN);
    } finally {
      await again.close();
    }
  }, 60_000);

  it("says it in the chat opened again when the process ended in the middle of the turn", async () => {
    const at = await world();
    const lost = await fullScreen(at, []);
    try {
      await lost.ask("read notes.txt", lost.waits);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Nothing of the first chat is ended or asked: it stands for one whose process is gone.
      const again = await fullScreen(at, []);
      try {
        await again.ask("go on", again.settled);
        expect(at.sent()).toContain("read notes.txt");
        expect(at.sent()).toContain("[the chat ended before this turn did]");
        expect(at.sent()).toContain(RAN);
      } finally {
        await again.close();
      }
    } finally {
      await lost.close();
    }
  }, 60_000);

  it("says it in the next command of a script", async () => {
    const at = await world();
    const sessionStore = new InMemoryDurableRunStore();
    const ask = async (text: string) => {
      const quiet = { isTTY: false, write: () => true };
      return await chatCommand(
        [
          "--model",
          "fixture",
          "--session",
          "s1",
          "--no-tui",
          "--json",
          "--dangerously-allow-all-tools",
          "--max-retries",
          "0",
          "-p",
          text,
        ],
        {
          stdout: quiet,
          stderr: quiet,
          isTty: false,
          provider: at.provider,
          workspace: at.workspace,
          memory: new InMemoryMemoryStore(),
          sessionStore,
          env: { ...process.env, ...at.env },
        } as never,
      );
    };
    expect(await ask("read notes.txt")).toBe(1);
    expect(await ask("go on")).toBe(0);
    expect(at.sent()).toContain(RAN);
  }, 60_000);
});
