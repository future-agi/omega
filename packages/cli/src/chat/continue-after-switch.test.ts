import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, InMemoryMemoryStore, type AgentSpec, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import {
  listChatSessionSummaries,
  persistTranscript,
  resolveSessionRecord,
  restoreBackgroundTaskRecords,
} from "./session-controls.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import {
  bindLiveChatSession,
  compareByLastActivity,
  resolveContinueTarget,
  switchLiveChatSession,
} from "./session-switch.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "fixture",
  model: "continue",
  tools: [],
};
const PROJECT = "continue";
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A folder with saved chats, and windows on it that open the files each for itself. */
function folder() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-continue-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const openStore = () => new ChatSessionStoreV2(path.join(root, "chat-sessions.json"));
  const window = async (startId: string) => {
    const store = openStore();
    const first = await resolveSessionRecord(store, AGENT, startId, PROJECT);
    bindLiveChatSession(store, { sessionId: startId, recordId: first.id });
    const waiting: ((text: string) => void)[] = [];
    const provider: ModelProvider = {
      id: PROJECT,
      supports: ["text"],
      generate: (request) =>
        new Promise((resolve, reject) => {
          waiting.push((content) => resolve({ content }));
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    };
    const memory = new InMemoryMemoryStore();
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app: createOmega({ providers: [provider], memory }),
      provider,
      memory,
      tools: [],
      io: { env: { ...process.env, OMEGA_HOME: path.join(root, "home") } },
      isTty: false,
      json: true,
      sessionStore: store,
      sessionRecord: first,
      sessionId: startId,
      projectId: PROJECT,
      workspaceRoot: root,
      getAgentSpec: () => AGENT,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      maxRetries: 0,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [
        { id: "researcher", name: "Researcher", scope: "read-only", instructions: "fixture" },
      ],
    });
    return {
      /** What `/new`, `/fork`, `/rewind` and `/resume` do to the open chat. */
      goTo: async (sessionId: string) => {
        const { id } = await resolveSessionRecord(store, AGENT, sessionId, PROJECT);
        switchLiveChatSession(store, { sessionId, recordId: id });
        await soon();
      },
      say: async (text: string) => {
        await persistTranscript(store, first.id, [
          { role: "user", content: text },
          { role: "assistant", content: "Understood." },
        ]);
        await soon();
      },
      startTask: async () => {
        await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "look" });
        await vi.waitFor(() => expect(waiting).toHaveLength(1), { timeout: 10_000 });
      },
      close: async () => {
        const silent = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        runtime.detachForExit();
        await runtime.shutdown();
        silent.mockRestore();
        await soon();
      },
    };
  };
  const chats = async () =>
    [...(await listChatSessionSummaries(openStore(), PROJECT, "nobody"))].sort(
      compareByLastActivity,
    );
  return {
    window,
    /** What `omega chat --continue` opens now. */
    next: async () => {
      const target = resolveContinueTarget(await chats());
      return target.kind === "resolved" ? target.sessionId : target.kind;
    },
    order: async () => (await chats()).map(({ id }) => id),
    tasksOf: async (sessionId: string) =>
      restoreBackgroundTaskRecords(
        await resolveSessionRecord(openStore(), AGENT, sessionId, PROJECT),
        { preserveRunning: true },
      ).map(({ task }) => task),
  };
}

describe("the chat that --continue opens", () => {
  it("is the one that was open when the window closed, after /new, /fork and /rewind", async () => {
    const { window, next } = folder();
    const one = await window("first");
    await one.say("one");
    await one.goTo("second");
    await one.say("two");
    await one.goTo("third");
    await one.say("three");
    await one.close();
    expect(await next()).toBe("third");
  });

  it("is the resumed one after /resume, also when nothing was said there", async () => {
    const { window, next } = folder();
    const before = await window("old");
    await before.say("old");
    await before.close();
    const one = await window("first");
    await one.say("one");
    await one.goTo("old");
    await one.close();
    expect(await next()).toBe("old");
  });

  it("is the first one again when nothing was said after /new", async () => {
    const { window, next } = folder();
    const one = await window("first");
    await one.say("one");
    await one.goTo("empty");
    await one.close();
    expect(await next()).toBe("first");
  });

  it("is the newest one also when a task of the first chat ends with the window, and that task stays with its chat", async () => {
    const { window, next, tasksOf } = folder();
    const one = await window("first");
    await one.say("one");
    await one.startTask();
    await one.goTo("second");
    await one.say("two");
    await one.close();
    expect(await next()).toBe("second");
    expect(await tasksOf("first")).toEqual(["look"]);
    expect(await tasksOf("second")).toEqual([]);
  }, 20_000);

  it("is the chat of the window that closed last, and a chat that only stood in its past does not move up", async () => {
    const { window, next, order } = folder();
    const one = await window("first");
    const two = await window("other");
    await one.say("one");
    await one.goTo("second");
    await one.say("two");
    await two.say("other");
    expect(await next()).toBe("other");
    await one.close();
    expect(await order()).toEqual(["second", "other", "first"]);
    await two.close();
    expect(await next()).toBe("other");
  });
});
