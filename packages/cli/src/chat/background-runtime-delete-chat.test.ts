/** What the runtime knows of the tasks that hold a chat's messages, and how a deletion ends them. The model is a stand-in. */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonValue, Message, ModelProvider, ModelRequest } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canStillRun, thisProcess } from "./lane-checkout-marks.js";
import {
  createLaneFixture,
  reply,
  ScriptedProvider,
  settle,
} from "./lane-runtime-fixture.test-helper.js";
import { registerLiveSession } from "./live-sessions.js";
import { helpersForModel } from "./words-of-chats.js";

const HISTORY: readonly Message[] = [
  { role: "user", content: "the boat is called Quokka" },
  { role: "assistant", content: "Good name." },
];

/** A model whose answers do not come. It ends its request `after` milliseconds after it was told to. */
function slowModel(after: number) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "slow",
    supports: ["text"],
    generate: (request) =>
      new Promise((_, reject) => {
        requests.push(request);
        request.signal?.addEventListener("abort", () => {
          setTimeout(() => reject(new Error("aborted")), after);
        });
      }),
  };
  return { provider, requests };
}

async function window(after = 0, history: readonly Message[] = HISTORY) {
  const { provider, requests } = slowModel(after);
  const fixture = await createLaneFixture({ provider, history });
  const start = async (task: string): Promise<void> => {
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task });
    // One is sent at a time here; the others wait for it.
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10_000 });
  };
  const working = async (sessionId = "lane-session") =>
    (await fixture.runtime.tasksWithMessagesOf!(sessionId)).map(({ id }) => id);
  return { ...fixture, provider, requests, start, working };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the tasks that work with the messages of a chat", () => {
  it("are known by the chat that they began in, also after a restart", async () => {
    const { start, working, durableTasks, runtime } = await window();
    await start("look");
    expect(await working()).toEqual(["bg-1"]);
    expect(await working("another chat")).toEqual([]);
    expect(await durableTasks()).toMatchObject([{ id: "bg-1", chat: "lane-session" }]);
    await runtime.shutdown();
  });

  it("are none when the chat had no messages yet", async () => {
    const { start, working, runtime } = await window(0, []);
    await start("look");
    expect(await working()).toEqual([]);
    await runtime.shutdown();
  });

  it("are not those that go on with a conversation of their own", async () => {
    const wait = new Promise<never>(() => undefined);
    const provider = new ScriptedProvider([reply("Done."), () => wait]);
    const { runtime, durableTasks } = await createLaneFixture({ provider, history: HISTORY });
    await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "look" });
    await settle(runtime);
    await runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(2));
    expect(JSON.stringify(provider.requests[1])).not.toContain("Quokka");
    expect(runtime.tasks[0]).toMatchObject({ status: "running", continued: true });
    expect(await runtime.tasksWithMessagesOf!("lane-session")).toEqual([]);
    expect(await durableTasks()).toMatchObject([{ continued: true }]);
  });
});

describe("a task whose window was killed", () => {
  const ended = (): number => spawnSync(process.execPath, ["-e", "0"]).pid;

  it("is known by the program that ran it", async () => {
    const window = await thisProcess();
    const startedAt = new Date().toISOString();
    expect(await canStillRun({ window, startedAt })).toBe(true);
    expect(await canStillRun({ window: { ...window, pid: ended() }, startedAt })).toBe(false);
    expect(await canStillRun({ startedAt })).toBe(true); // of an older version: nobody knows
    // Nobody here can ask a program of another machine: its word counts for a day.
    const other = { ...window, host: "elsewhere", boot: "another", space: "another" };
    expect(await canStillRun({ window: other, startedAt })).toBe("maybe");
    expect(await canStillRun({ window: other, startedAt, left: true })).toBe(false);
    const longAgo = "2020-01-01T00:00:00.000Z";
    expect(await canStillRun({ window: other, startedAt: longAgo })).toBe(false);
  });

  it.each(["the line chat", "the full screen"])(
    "is saved as left when %s is left, and is itself again after the next start",
    async (screen) => {
      const { start, runtime, durable, durableTasks, sessionStore, provider } = await window();
      await start("look");
      expect((await durableTasks())[0]!.left).toBeUndefined();
      runtime.detachForExit();
      await (screen === "the line chat" ? runtime.reportKeptWork() : runtime.shutdown());
      const [saved] = await durableTasks();
      expect(saved).toMatchObject({ status: "running", left: true });
      expect(await canStillRun(saved!)).toBe(false);

      const sessionRecord = await durable();
      const later = await createLaneFixture({ provider, sessionStore, sessionRecord });
      expect(later.runtime.tasks[0]!.status).toBe("stale");
      await later.runtime.resumeBackgroundTask("bg-1", true);
      expect(await later.durableTasks()).toMatchObject([{ status: "running" }]);
      expect((await later.durableTasks())[0]!.left).toBeUndefined();
      await later.runtime.shutdown();
    },
  );

  it("does not count as at work in another window that has the chat open", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-killed-window-"));
    vi.stubEnv("OMEGA_HOME", home);
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    const entry = registerLiveSession({
      sessionId: "lane-session",
      workspace: process.cwd(),
      surface: "fullscreen",
      pid: other.pid!,
    });
    try {
      const { start, runtime, durable, sessionStore, provider } = await window();
      await start("look");
      const saved = await durable();
      const tasks = saved.metadata!["backgroundTasks"] as unknown as readonly {
        readonly window: { readonly pid: number };
      }[];
      expect(tasks[0]!.window.pid).toBe(process.pid);
      const lookAgain = async (pid: number) => {
        const backgroundTasks = tasks.map((task) => ({ ...task, window: { ...task.window, pid } }));
        const metadata = {
          ...saved.metadata,
          backgroundTasks: backgroundTasks as unknown as JsonValue,
        };
        await sessionStore.update(saved.id, { metadata });
        const sessionRecord = await durable();
        const later = await createLaneFixture({ provider, sessionStore, sessionRecord });
        return (await later.runtime.tasksWithMessagesOf!("lane-session")).map(({ id }) => id);
      };
      expect(await lookAgain(process.pid)).toEqual(["bg-1"]);
      expect(await lookAgain(ended())).toEqual([]);
      await runtime.shutdown();
    } finally {
      entry.close();
      other.kill("SIGKILL");
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a deletion stops them", () => {
  it("and waits until each has ended", async () => {
    const { start, runtime, requests, working } = await window(300);
    await start("look");
    await start("look again");
    const ended: string[] = [];
    for (const task of runtime.tasks) void task.promise.then(() => ended.push(task.id));
    const { left } = await runtime.stopTasks!([{ id: "bg-1" }, { id: "bg-2" }]);
    expect(left).toEqual([]);
    expect(ended.sort()).toEqual(["bg-1", "bg-2"]);
    expect(runtime.tasks.map(({ status }) => status)).toEqual(["cancelled", "cancelled"]);
    await settle(runtime);
    expect(requests).toHaveLength(1); // the one that waited sends nothing either
    expect(await working()).toEqual([]);
  });

  it("and names the one that has not ended after a few seconds", async () => {
    const { start, runtime } = await window();
    await start("look");
    runtime.tasks[0]!.promise = new Promise(() => undefined); // such as a program of it that does not end
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { stopTasks, tasksWithMessagesOf } = runtime;
    // The second time too: "cancelled" does not mean that it has ended.
    for (const _ of [1, 2]) {
      const stopped = stopTasks!([{ id: "bg-1" }]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await stopped).left.map(({ id }) => id)).toEqual(["bg-1"]);
      const working = tasksWithMessagesOf!("lane-session");
      await vi.advanceTimersByTimeAsync(10);
      expect((await working).map(({ id }) => id)).toEqual(["bg-1"]);
      expect(runtime.tasks[0]!.status).toBe("cancelled");
    }
  });
});

describe("the tools of the model after a deletion", () => {
  const seenByModel = (runtime: Parameters<typeof helpersForModel>[0]) =>
    helpersForModel(runtime, () => true)
      .getBackgroundTasks()
      .map(({ id }) => id);

  it("see no task that began in the deleted chat, also after a restart; the person does", async () => {
    const provider = new ScriptedProvider([reply("the wombat"), reply("more"), reply("new")]);
    const { runtime, sessionStore, durable } = await createLaneFixture({ provider });
    const ask = async (task: string): Promise<void> => {
      await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task });
      await settle(runtime);
    };
    await ask("look");
    expect(seenByModel(runtime)).toEqual(["bg-1"]);
    await runtime.chatWasDeleted!("another chat", new Date().toISOString());
    expect(seenByModel(runtime)).toEqual(["bg-1"]);
    await runtime.chatWasDeleted!("lane-session", new Date().toISOString());
    expect(seenByModel(runtime)).toEqual([]);
    expect(runtime.tasks.map(({ id }) => id)).toEqual(["bg-1"]);

    const sessionRecord = await durable();
    const later = await createLaneFixture({ provider, sessionStore, sessionRecord });
    expect(later.runtime.tasks.map(({ id }) => id)).toEqual(["bg-1"]);
    expect(seenByModel(later.runtime)).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await ask("look anew");
    expect(seenByModel(runtime)).toEqual(["bg-2"]);
    // The person goes on with the old one: it is work of the chat of now.
    await runtime.continueBackgroundTask({ id: "bg-1", message: "more", source: "operator" });
    await settle(runtime);
    expect(seenByModel(runtime)).toEqual(["bg-1", "bg-2"]);
  });

  it("see none that an older version left in a chat that was deleted", async () => {
    const provider = new ScriptedProvider([reply("the wombat")]);
    const first = await createLaneFixture({ provider });
    await first.runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "look" });
    await settle(first.runtime);
    const saved = await first.durable();
    const deletedAt = new Date().toISOString();
    const sessionRecord = { ...saved, metadata: { ...saved.metadata, deletedAt } };
    const { runtime } = await createLaneFixture({ provider, sessionRecord });
    expect(runtime.tasks.map(({ id }) => id)).toEqual(["bg-1"]);
    expect(seenByModel(runtime)).toEqual([]);
  });
});
