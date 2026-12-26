/**
 * "go on" after a turn that ended without an answer, because the provider gave up, the person pressed Esc or the process
 * ended: the model hears which tools had run, in the same chat and in the same chat opened again, so it does not run them
 * twice.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { AT_A_PROVIDER, ON_THIS_COMPUTER } from "../places-of-words.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

/** What the file holds that the model had read: it is in the request again, as the result of its call. */
const READ = "read once";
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
    ).includes("go on") || JSON.stringify(request.messages).includes("to go on with it");
  const provider = functionModel({
    id: "fixture",
    stream: true,
    respond(request) {
      if (request.agent.id === "chat-sort-said") return '["fact"]'; // whether what is saved is a rule (sort-said.ts)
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
  const { createLiveTuiController } = await import("./live-controller.js");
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
      expect(chat.controller.hasInterruptedTurn?.()).toBe(true);
      await chat.ask("go on", chat.settled);
      expect(at.sent()).toContain(READ);
      expect(at.sent().split(READ)).toHaveLength(2);
      expect(chat.controller.hasInterruptedTurn?.()).toBe(false);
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
      expect(at.sent()).toContain("[the user stopped this turn before it was finished]");
      expect(at.sent()).toContain(READ);
    } finally {
      await chat.close();
    }
    const again = await fullScreen(at, []);
    try {
      // The turn before had its answer: what it read is in there, and the list says what had run.
      await again.ask("go on, please", again.settled);
      expect(at.sent()).toContain('- file_read {"path":"notes.txt"}: finished');
      expect(at.sent()).not.toContain(READ);
    } finally {
      await again.close();
    }
  }, 60_000);

  it("goes on with /continue from what was read, also in the chat opened again", async () => {
    const at = await world();
    const chat = await fullScreen(at, []);
    try {
      await chat.ask("read notes.txt", chat.waits);
      chat.controller.interrupt();
      expect(chat.controller.hasInterruptedTurn?.()).toBe(true);
    } finally {
      await chat.close();
    }
    const again = await fullScreen(at, []);
    try {
      const before = at.requests.length;
      expect(again.controller.hasInterruptedTurn?.()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(at.requests).toHaveLength(before); // nothing goes on by itself
      expect(again.controller.resumeInterrupted?.()).toBe(true);
      await vi.waitFor(() => expect(again.settled()).toBe(true), { timeout: 20_000 });
      const sent = at.requests[before]!.messages;
      expect(
        sent.filter(({ role }) => role === "tool").map(({ content }) => String(content)),
      ).toEqual([expect.stringContaining(READ)]);
      // The person's message is what they said, for memory and for the check of the answer; that it goes on stands before it.
      const from = sent.findIndex(({ content }) =>
        String(content).includes("do nothing a second time"),
      );
      expect(sent[from]?.role).not.toBe("user");
      expect(from).toBeLessThan(sent.map(({ role }) => role).lastIndexOf("user"));
      const asked = sent.filter(({ role }) => role === "user").at(-1);
      expect(String(asked?.content).endsWith("read notes.txt")).toBe(true);
      expect(String(asked?.content)).not.toContain("was stopped before");
      expect(again.controller.hasInterruptedTurn?.()).toBe(false);
    } finally {
      await again.close();
    }
  }, 60_000);

  it("does not hold what was read any more once a fact was forgotten", async () => {
    const at = await world();
    const chat = await fullScreen(at, []);
    try {
      await chat.controller.rememberUserFact?.("The weekly files start with three stars");
      await chat.ask("read notes.txt", chat.waits);
      chat.controller.interrupt();
      const erased = await chat.controller.forgetUserFact?.("weekly files three stars");
      expect(erased).not.toEqual([]);
      await chat.ask("go on", chat.settled);
      expect(at.sent()).not.toContain(READ);
      expect(at.sent()).toContain('- file_read {"path":"notes.txt"}: finished');
    } finally {
      await chat.close();
    }
  }, 60_000);

  it.each([
    ["the list alone when the chat is opened again by itself", ["--session", "s1"], false],
    ["all when the person named a model for it", ["--model", "fixture"], true],
  ])(
    "sends a provider of what was read on a model of this computer %s",
    async (_name, typed, goesAlong) => {
      const at = await world();
      const chat = await fullScreen(at, []);
      try {
        await chat.ask("read notes.txt", chat.waits);
        chat.controller.interrupt();
      } finally {
        await chat.close();
      }
      const records = path.join(at.workspace, ".omega/chat-sessions.v2/records");
      const [name] = (await readdir(records)).filter((file) => file.endsWith(".json"));
      const saved = await readFile(path.join(records, name!), "utf8");
      expect(saved).toContain(`"ranAt": "${AT_A_PROVIDER}"`);
      await writeFile(
        path.join(records, name!),
        saved.replaceAll(`"ranAt": "${AT_A_PROVIDER}"`, `"ranAt": "${ON_THIS_COMPUTER}"`),
      );
      // The next program notes what was typed before it fills in the rest.
      vi.resetModules();
      (await import("../kept-backend.js")).startedWithArgs(typed);
      const again = await fullScreen(at, []);
      try {
        await again.ask("go on", again.settled);
        expect(at.sent().includes(READ)).toBe(goesAlong);
        // The steps themselves need no list beside them.
        const list = '- file_read {"path":"notes.txt"}: finished';
        expect(at.sent().includes(list)).toBe(!goesAlong);
      } finally {
        await again.close();
      }
    },
    60_000,
  );

  it("goes on with a turn in the middle of which the person left the chat", async () => {
    const at = await world();
    const chat = await fullScreen(at, []);
    await chat.ask("read notes.txt", chat.waits);
    await chat.close();
    const again = await fullScreen(at, []);
    try {
      expect(again.controller.hasInterruptedTurn?.()).toBe(true);
      await again.ask("go on", again.settled);
      expect(at.sent()).toContain(READ);
      expect(at.sent()).toContain("[the chat ended before this turn did]");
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
        expect(at.sent()).toContain("The last steps before the end can be missing here.");
        expect(at.sent()).toContain(READ);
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
    expect(at.sent()).toContain(READ);
  }, 60_000);
});
