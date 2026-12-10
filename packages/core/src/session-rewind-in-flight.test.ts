import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import type { ModelProvider } from "./types.js";

// A rewind called while a run on the session is in flight does not pop that run's turn, which the caller did not see.
function fixture(hold: { entered: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> }) {
  const store = new InMemoryThreadStore();
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(request) {
      const last = request.messages.at(-1)?.content;
      if (last === "In flight") { hold.entered.resolve(); await hold.resume.promise; }
      return { content: `reply to ${String(last)}` };
    }
  };
  const app = createOmega({ threadStore: store, providers: [provider],
    agents: [agent({ id: "bot", name: "Bot", model: provider.id, instructions: "Reply.", memory: false, tools: [] })] });
  return { app, store };
}

describe("session rewind with a run in flight", () => {
  it("rejects after the run ends and keeps the run's turn; a later rewind pops it", async () => {
    const hold = { entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
    const { app, store } = fixture(hold);
    const session = app.session({ id: "fir" });
    await session.run("Seen");
    const run = session.run("In flight");
    await hold.entered.promise;
    const rewind = session.rewind(2);
    const settled = rewind.then(() => "resolved", (error: Error) => error.message);
    hold.resume.resolve();
    await run;
    expect(await settled).toMatch(/Session rewind refused: a run on the session was in progress/);
    expect((await store.load("fir")).map((m) => m.content)).toEqual(["Seen", "reply to Seen", "In flight", "reply to In flight"]);
    expect((await session.rewind(2)).map((m) => m.content)).toEqual(["In flight", "reply to In flight"]);
    expect((await store.load("fir")).map((m) => m.content)).toEqual(["Seen", "reply to Seen"]);
  });

  it("a clear called while a run is in flight still waits and then clears", async () => {
    const hold = { entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
    const { app, store } = fixture(hold);
    const session = app.session({ id: "fir" });
    const run = session.run("In flight");
    await hold.entered.promise;
    const clear = session.clear();
    hold.resume.resolve();
    await run;
    await clear;
    expect(await store.load("fir")).toEqual([]);
  });
});
