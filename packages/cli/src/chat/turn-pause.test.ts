import {
  ModelProviderOperationDeadlineError,
  withModelProviderOperationDeadline,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createLaneFixture, ScriptedProvider } from "./lane-runtime-fixture.test-helper.js";
import { createModelCallMeter } from "./model-call-meter.js";
import { runAsBackgroundLane } from "./reduced-run-stop.js";
import {
  TurnPause,
  holdBeforeTimeLimit,
  holdPausedTurn,
  pauseTurn,
  runTurnTeam,
} from "./turn-pause.js";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** Runs `start` in a paused turn and says whether it began before and after `/resume`. */
async function heldUntilResume(start: (began: () => void) => unknown): Promise<[boolean, boolean]> {
  const pause = new TurnPause();
  pause.pause();
  let begun = false;
  const work = pause.run(async () => start(() => (begun = true)));
  await tick();
  const before = begun;
  pause.resume();
  await work;
  return [before, begun];
}

describe("the gate of a paused turn", () => {
  it("holds nothing outside a turn, and nothing while the turn is not paused", () => {
    expect(holdPausedTurn()).toBeUndefined();
    expect(new TurnPause().run(() => holdPausedTurn())).toBeUndefined();
  });

  it("holds until /resume, and again after a second /pause in the same moment", async () => {
    const pause = new TurnPause();
    pause.pause();
    let through = false;
    const held = pause.run(() => holdPausedTurn())!.then(() => (through = true));
    pause.resume();
    pause.pause();
    await tick();
    expect(through).toBe(false);
    pause.resume();
    await held;
    expect(through).toBe(true);
  });

  it("lets nothing start once the turn is stopped or the caller gives up", async () => {
    const pause = new TurnPause();
    pause.pause();
    const giveUp = new AbortController();
    const stopped = pause.run(() => holdPausedTurn())!;
    const cancelled = pause.run(() => holdPausedTurn(giveUp.signal))!;
    giveUp.abort(new Error("cancelled"));
    await expect(cancelled).rejects.toThrow("cancelled");
    pause.stop();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not hold what a background agent starts, also when the turn started that agent", () => {
    const pause = new TurnPause();
    pause.pause();
    expect(pause.run(() => runAsBackgroundLane(() => holdPausedTurn()))).toBeUndefined();
  });

  it.each(["generate", "stream"] as const)(
    "holds a model call (%s) before it is sent",
    async (how) => {
      const leaf = (sent: () => void): ModelProvider => ({
        id: "fixture",
        supports: ["text"],
        generate: async () => {
          sent();
          return { content: "" };
        },
        async *stream() {
          sent();
          yield { kind: "model.stream.completed", response: { content: "" } };
        },
      });
      const request: ModelRequest = {
        agent: { id: "chat", name: "Chat", model: "fixture", instructions: "Answer." },
        messages: [{ role: "user", content: "hello" }],
        tools: [],
        modalities: ["text"],
      };
      const meter = createModelCallMeter({
        getContext: () => ({ providerId: "fixture", model: "fixture" }),
      });
      expect(
        await heldUntilResume(async (sent) => {
          const provider = meter.wrapProvider(leaf(sent));
          if (how === "generate") await provider.generate(request);
          else for await (const event of provider.stream!(request)) void event;
        }),
      ).toEqual([false, true]);
    },
  );

  it("holds a model call that got its place in the budgets during the pause, and gives the place back", async () => {
    const pause = new TurnPause();
    const waiting: (() => void)[] = [];
    let taken = 0;
    let sent = 0;
    const provider = createModelCallMeter({
      getContext: () => ({ providerId: "fixture", model: "fixture" }),
      admitCall: () =>
        new Promise((resolve) => {
          waiting.push(() => {
            taken += 1;
            resolve(() => (taken -= 1));
          });
        }),
    }).wrapProvider({
      id: "fixture",
      supports: ["text"],
      generate: async () => {
        sent += 1;
        return { content: "" };
      },
    });
    const answer = pause.run(() =>
      provider.generate({ messages: [], tools: [] } as unknown as ModelRequest),
    );
    await tick();
    pause.pause();
    waiting.shift()!();
    await tick();
    expect([sent, taken]).toEqual([0, 0]);
    pause.resume();
    await tick();
    waiting.shift()!();
    await answer;
    expect([sent, taken]).toEqual([1, 0]);
  });

  describe.each(["generate", "stream"] as const)("in front of a time limit (%s)", (how) => {
    const request = { messages: [], tools: [] } as unknown as ModelRequest;
    const LIMIT_MS = 100;
    const timedOut = (error: unknown): boolean =>
      error instanceof ModelProviderOperationDeadlineError;
    /** Asks once, in a turn of `pause`, a provider with the time limit; `send` is what the server does. */
    async function ask(
      pause: TurnPause,
      send: (signal: AbortSignal) => Promise<void>,
    ): Promise<unknown> {
      const answer = async (asked: ModelRequest) => {
        await send(asked.signal!);
        return { content: "answer" };
      };
      const provider = holdBeforeTimeLimit(
        withModelProviderOperationDeadline(
          {
            id: "fixture",
            supports: ["text"],
            generate: answer,
            async *stream(asked) {
              // What the retry layer says first when it asks a second time.
              yield { kind: "model.stream.retracted", metadata: { retry: 1 } };
              yield { kind: "model.stream.completed", response: await answer(asked) };
            },
          },
          LIMIT_MS,
        ),
        timedOut,
      );
      return pause.run(async () => {
        if (how === "generate") return (await provider.generate(request)).content;
        let content: unknown;
        for await (const event of provider.stream!(request))
          if (event.kind === "model.stream.completed") content = event.response?.content;
        return content;
      });
    }
    const longPause = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, LIMIT_MS * 3));

    it("does not let the limit run out while the call waits for /resume", async () => {
      const pause = new TurnPause();
      pause.pause();
      let sent = 0;
      const answer = ask(pause, async () => void (sent += 1));
      await longPause();
      expect(sent).toBe(0);
      pause.resume();
      expect(await answer).toBe("answer");
      expect(sent).toBe(1);
    });

    it("asks again after /resume when the pause came between two tries", async () => {
      const pause = new TurnPause();
      let tries = 0;
      let sent = 0;
      const answer = ask(pause, async (signal) => {
        tries += 1;
        if (tries === 1) pause.pause(); // the first try failed, and the second one waits behind the limit
        await holdPausedTurn(signal);
        sent += 1;
      });
      await longPause();
      expect(sent).toBe(0);
      pause.resume();
      expect(await answer).toBe("answer");
      expect([tries, sent]).toEqual([2, 1]);
    });

    it("asks again with the whole limit after a pause that left little of it", async () => {
      const pause = new TurnPause();
      const wait = (part: number): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, LIMIT_MS * part));
      let tries = 0;
      let sent = 0;
      const answer = ask(pause, async (signal) => {
        tries += 1;
        if (tries === 1) pause.pause();
        await holdPausedTurn(signal);
        sent += 1;
        await wait(0.6);
        signal.throwIfAborted();
      });
      await wait(0.6);
      pause.resume();
      expect(await answer).toBe("answer");
      expect([tries, sent]).toEqual([2, 1]);
    });

    it("sends nothing when the turn is stopped while the call waits behind the limit", async () => {
      const pause = new TurnPause();
      let tries = 0;
      const answer = ask(pause, async (signal) => {
        tries += 1;
        pause.pause();
        await holdPausedTurn(signal);
      });
      await tick();
      pause.stop();
      await expect(answer).rejects.toMatchObject({ name: "AbortError" });
      expect(tries).toBe(1);
    });

    it("does not ask again once the answer has begun", async () => {
      const pause = new TurnPause();
      let asked = 0;
      const provider = holdBeforeTimeLimit(
        withModelProviderOperationDeadline(
          {
            id: "fixture",
            supports: ["text"],
            generate: async () => ({ content: "" }),
            async *stream({ signal }) {
              asked += 1;
              yield { kind: "model.stream.delta", content: "half" };
              pause.pause();
              await holdPausedTurn(signal);
            },
          },
          LIMIT_MS,
        ),
        timedOut,
      );
      const answer = pause.run(async () => {
        for await (const _event of provider.stream!(request));
      });
      await expect(answer).rejects.toBeInstanceOf(ModelProviderOperationDeadlineError);
      expect(asked).toBe(1);
    });

    it("still ends a call that nothing held", async () => {
      let sent = 0;
      const answer = ask(new TurnPause(), () => new Promise(() => (sent += 1)));
      await expect(answer).rejects.toBeInstanceOf(ModelProviderOperationDeadlineError);
      expect(sent).toBe(1);
    });
  });

  it("holds a background agent before it is listed as running", async () => {
    const fixture = await createLaneFixture({ provider: new ScriptedProvider([]) });
    const workflowRun = {
      protocol: "omega-chat-background-workflow-run/v1",
      command: "/release-notes",
      workflowId: "release-notes",
      workflowPath: "/tmp/fixture/release-notes.workflow.json",
      scope: "workspace",
      storePath: "/tmp/fixture/workflow-runs.json",
      phase: "running",
    } as const;
    const run = async () => ({ status: "done", result: "drafted" }) as const;
    const listed = (): number => fixture.runtime.tasks.length;
    const pause = new TurnPause();
    pause.pause();
    const starts = pause.run(() => [
      fixture.runtime.startBackgroundTaskFromTool({
        agentId: "researcher",
        task: "compare the two files",
      }),
      fixture.runtime.startExternalLane({
        target: "workflow",
        task: "/release-notes",
        workflowRun,
        run,
      }),
    ]);
    let answers = 0;
    const count = (): void => void (answers += 1);
    const again = pause.run(() => [
      fixture.runtime
        .continueBackgroundTask({ id: "bg-9", message: "go on", source: "operator" })
        .then(count),
      fixture.runtime
        .relaunchExternalLane("bg-9", {
          target: "workflow",
          task: "/release-notes",
          workflowRun,
          run,
        })
        .then(count),
    ]);
    await tick();
    expect([listed(), answers]).toEqual([0, 0]);
    pause.resume();
    await Promise.all([...starts, ...again]);
    expect([listed(), answers]).toEqual([2, 2]);
  });
});

describe("a team of the turn", () => {
  it("waits for /resume before it starts", async () => {
    expect(await heldUntilResume((began) => runTurnTeam(async () => began()))).toEqual([
      false,
      true,
    ]);
  });

  it("is not paused part-way: /pause says so and changes nothing", async () => {
    const pause = new TurnPause();
    let finish!: () => void;
    const team = pause.run(() => runTurnTeam(() => new Promise<void>((done) => (finish = done))));
    await tick();
    const answer = pauseTurn(pause, true, 0);
    expect(answer).toMatchObject({
      paused: false,
      text: expect.stringMatching(/^Not paused: a team .* \/stop/u),
    });
    expect(pause.paused).toBe(false);
    finish();
    await team;
    expect(pauseTurn(pause, true, 0).paused).toBe(true);
  });
});

describe("what /pause answers", () => {
  it("says that there is nothing to pause between turns", () => {
    const pause = new TurnPause();
    expect(pauseTurn(pause, false, 2)).toEqual({
      paused: false,
      text: "No turn is running, so there is nothing to pause.",
    });
    expect(pause.paused).toBe(false);
  });

  it("names the background agents that go on and still cost money", () => {
    expect(pauseTurn(new TurnPause(), true, 0).text).not.toContain("background");
    expect(pauseTurn(new TurnPause(), true, 1).text).toContain(
      "\n1 background agent goes on and is still charged; /ps shows it.",
    );
    const pause = new TurnPause();
    pause.pause();
    expect(pauseTurn(pause, true, 2).text).toBe(
      "The turn is already paused. /resume continues it.\n2 background agents go on and are still charged; /ps shows them.",
    );
  });
});
