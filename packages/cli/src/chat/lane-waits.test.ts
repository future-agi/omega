import { describe, expect, it, vi } from "vitest";
import {
  createOmega,
  createRetryingModelProvider,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  ModelProviderHttpError,
  type AgentSpec,
  type ModelProvider,
  type ModelRetryOptions,
  withRefusedRetry,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { formatBackgroundArtifact, formatBackgroundTasks } from "./background-tasks.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { createTurnResends, withLineModelRetry } from "./chat-model-retry.js";
import { tellChatOfWaits } from "./inner-waits.js";
import {
  createLaneTurns,
  providerWaitText,
  tellAgentOfResume,
  tellAgentOfWait,
  type ProviderWaiter,
} from "./lane-waits.js";
import { rateLimitBackoff } from "./retry-policy.js";
import { createTransportRetryHud } from "./tui/transport-retry-hud.js";

const limited = () => new ModelProviderHttpError("Model provider m failed: 429", 429);
const provider = (id: string) => ({ id, supports: ["text"] }) as unknown as ModelProvider;
const signal = new AbortController().signal;

describe("the turns of background agents at their providers", () => {
  it("agents on one provider wait together, and one on another provider is asked at once", async () => {
    const inTurn = createLaneTurns();
    const asked: string[] = [];
    const tasks: Record<string, ProviderWaiter> = { one: {}, two: {}, other: {} };
    let answer = (): void => {};
    let end = (): void => {};
    const [mine, others] = [provider("mine"), provider("others")];
    const one = inTurn(tasks.one!, mine, signal, async (leftProvider) => {
      asked.push("one");
      tellAgentOfWait(limited(), 12_000);
      await new Promise<void>((resolve) => (answer = resolve));
      tellAgentOfResume();
      leftProvider();
      tellAgentOfWait(limited(), 3_000);
      await new Promise<void>((resolve) => (end = resolve));
    });
    const two = inTurn(tasks.two!, mine, signal, async () => void asked.push("two"));
    await inTurn(tasks.other!, others, signal, async () => {
      asked.push("other");
      expect(tasks.other!.providerWait?.()).toBeUndefined();
    });
    expect(asked).toEqual(["one", "other"]);
    expect(tasks.one!.providerWait?.()).toMatchObject({ reason: "The provider asks for a pause" });
    expect(tasks.two!.providerWait?.()).toEqual(tasks.one!.providerWait?.());
    answer();
    await two;
    expect(asked).toEqual(["one", "other", "two"]);
    // Its later calls are its own: nobody stands behind them.
    expect(tasks.one!.providerWait?.()).toBeDefined();
    const three: ProviderWaiter = {};
    await inTurn(three, mine, signal, async () => {
      expect(three.providerWait?.()).toBeUndefined();
    });
    end();
    await one;
    expect(Object.values(tasks).map((task) => task.providerWait)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("nothing of a wait is left when the agent that waited is stopped", async () => {
    const inTurn = createLaneTurns();
    const mine = provider("mine");
    const [first, second]: ProviderWaiter[] = [{}, {}];
    const stopped = inTurn(first!, mine, signal, async () => {
      tellAgentOfWait(limited(), 60_000);
      throw new DOMException("stopped", "AbortError");
    });
    const next = inTurn(second!, mine, signal, async () => second!.providerWait?.());
    await expect(stopped).rejects.toThrow("stopped");
    expect(await next).toBeUndefined();
  });

  it("says the time of the next try, and nothing of another failure", async () => {
    const inTurn = createLaneTurns();
    const task: ProviderWaiter = {};
    await inTurn(task, provider("m"), signal, async () => {
      tellAgentOfWait(new ModelProviderHttpError("failed: 500", 500), 1_000);
      expect(task.providerWait?.()).toBeUndefined();
      tellAgentOfWait(limited(), 12_000);
      expect(providerWaitText(task.providerWait!()!)).toMatch(
        /^The provider asks for a pause; trying again in 12 s, at \d\d:\d\d:\d\d$/u,
      );
    });
    expect(providerWaitText({ reason: "Busy", until: Date.now() - 1 })).toBe(
      "Busy; trying again now",
    );
    tellAgentOfWait(limited(), 1); // the chat's own call: nobody is told, and nothing breaks
  });
});

/** Which line of the chat hears the retries: the line chat, the full screen, or a gateway that has a layer of its own. */
const LAYERS = {
  "the line chat": (inner: ModelProvider, sleep: () => Promise<void>) =>
    retrying(
      inner,
      sleep,
      createTurnResends(() => false),
    ),
  "the full screen": (inner: ModelProvider, sleep: () => Promise<void>) =>
    retrying(
      inner,
      sleep,
      createTransportRetryHud({
        isForeground: () => false,
        currentLabel: () => undefined,
        show: () => {},
        maxRetries: () => 3,
      }),
    ),
  "a gateway in the line chat": (inner: ModelProvider, sleep: () => Promise<void>) =>
    withLineModelRetry(retrying(inner, sleep, tellChatOfWaits), undefined, {}),
};
const retrying = (
  inner: ModelProvider,
  sleep: () => Promise<void>,
  told: Pick<ModelRetryOptions, "onRetry" | "onRetryResume">,
): ModelProvider =>
  createRetryingModelProvider(
    inner,
    withRefusedRetry({ sleep, ...rateLimitBackoff({ totalMs: 90_000 }), ...told }),
  );

describe("/tasks while the provider of an agent asks for a pause", () => {
  it.each(Object.entries(LAYERS))("shows the wait and its end: %s", async (_layer, layer) => {
    let sent = 0;
    let goOn = (): void => {};
    const waiting = layer(
      {
        id: "limited",
        supports: ["text"],
        generate: async () => {
          sent += 1;
          if (sent === 1) throw limited();
          return { content: "artifact one" };
        },
      } as ModelProvider,
      () => new Promise<void>((resolve) => (goOn = resolve)),
    );
    const free = {
      id: "free",
      supports: ["text"],
      generate: async () => ({ content: "artifact two" }),
    } as ModelProvider;
    let current = waiting;
    const agent = (): AgentSpec => ({
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: current.id,
      tools: [],
    });
    const memory = new InMemoryMemoryStore();
    const sessionStore = new InMemoryDurableRunStore();
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app: createOmega({ providers: [waiting, free], memory }),
      provider: waiting,
      getProvider: () => current,
      memory,
      tools: [],
      io: { stdout: { write: () => true } },
      isTty: false,
      json: false,
      sessionStore,
      sessionRecord: await sessionStore.create({
        agent: agent(),
        input: { input: "", sessionId: "waits", workspaceId: "project" },
        metadata: { chatSessionId: "waits", projectId: "project" },
      }),
      sessionId: "waits",
      projectId: "project",
      workspaceRoot: process.cwd(),
      getAgentSpec: agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [
        { id: "researcher", name: "Researcher", scope: "read-only", instructions: "Inspect only." },
      ],
      worktreeSweepFs: {
        listCandidates: () => [],
        directorySizeBytes: () => 0,
        removeDirectory: () => {},
      },
    });
    const start = async (task: string): Promise<void> => {
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task });
      expect(started).toMatchObject({ ok: true });
    };
    await start("one");
    await start("two");
    await vi.waitFor(() => expect(formatBackgroundTasks(runtime.tasks, false)).toContain("waits "));
    const list = formatBackgroundTasks(runtime.tasks, false);
    expect(list.match(/bg-\d +waiting/gu)).toHaveLength(2); // the second stands behind the first
    expect(list).toMatch(
      /waits {3}: The provider asks for a pause; trying again in \d+ s, at \d\d:/u,
    );
    expect(formatBackgroundArtifact(runtime.tasks[0], false)).toContain(
      "bg-1 waits. The provider asks",
    );
    const json = JSON.parse(formatBackgroundTasks(runtime.tasks, true)) as {
      tasks: { status: string; providerWait?: { until: string } }[];
    };
    expect(json.tasks[0]).toMatchObject({
      status: "running",
      providerWait: { reason: "The provider asks for a pause" },
    });
    expect(Date.parse(json.tasks[0]!.providerWait!.until)).toBeGreaterThan(Date.now() - 1_000);

    current = free; // as after /model
    await start("three");
    await vi.waitFor(() => expect(runtime.tasks[2]?.status).toBe("done"));
    expect(sent).toBe(1);

    goOn();
    await vi.waitFor(() =>
      expect(runtime.tasks.map((task) => task.status)).toEqual(["done", "done", "done"]),
    );
    const after = formatBackgroundTasks(runtime.tasks, false);
    expect(after).not.toMatch(/waiting|waits/u);
  });
});
