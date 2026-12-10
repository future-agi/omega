import { describe, expect, it } from "vitest";
import { agent, createOmega, type OmegaApp, type OmegaAppOptions } from "./framework.js";
import { createMajorityVoting } from "./majority-voting.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import type { ModelProvider, ModelRequest } from "./types.js";

function lastUserText(request: ModelRequest): string {
  const last = request.messages.filter(m => m.role === "user").at(-1);
  return typeof last?.content === "string" ? last.content : "";
}

function fixture(options: OmegaAppOptions, generate: (request: ModelRequest, app: OmegaApp) => Promise<string>) {
  let app!: OmegaApp;
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(request) { return { content: await generate(request, app) }; }
  };
  app = createOmega(Object.assign(options, { providers: [provider], autoTracing: false, agents: ["bot", "v0", "v1", "v2"].map(id =>
    agent({ id, name: id, model: provider.id, instructions: "Reply.", memory: false, tools: [] })) }));
  return app;
}

// A store whose clear pauses while the test holds it, so the edit stays active.
function slowClearStore() {
  const store = new InMemoryThreadStore(), clearing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const clear = store.clear.bind(store);
  Object.assign(store, { async clear(id: string) { clearing.resolve(); await finish.promise; return clear(id); } });
  return { store, clearing, finish };
}

function within<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`hung for ${ms} ms`)), ms))]);
}

describe("session transcript run serialization", () => {
  it.each([{}, { threadMutations: false }])("a nested same-session app.run completes (%o)", async extra => {
    const store = new InMemoryThreadStore();
    const app = fixture({ threadStore: store, ...extra }, async (request, self) => {
      if (lastUserText(request) === "Outer") {
        const inner = await self.run("bot", "Inner", { sessionId: "fir" });
        return `outer saw ${inner.content}`;
      }
      return "inner answer";
    });
    const result = await within(app.run("bot", "Outer", { sessionId: "fir" }));
    expect(result.content).toBe("outer saw inner answer");
    expect((await store.load("fir")).map(m => m.content)).toEqual(["Inner", "inner answer", "Outer", "outer saw inner answer"]);
  });

  it.each([{}, { threadMutations: false }])("majorityVoting voters on a threadStore session run in parallel (%o)", async extra => {
    let active = 0, maxActive = 0;
    const app = fixture({ threadStore: new InMemoryThreadStore(), ...extra }, async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
      return "red";
    });
    const result = await within(createMajorityVoting({ app, voters: ["v0", "v1", "v2"] }).run("Question", { sessionId: "fir", history: [] }));
    expect(result.winner).toBe("red");
    expect(maxActive).toBe(3);
  });

  it.each([{}, { threadMutations: false }])("runs that load one session transcript overlap (%o)", async extra => {
    let active = 0, maxActive = 0;
    const app = fixture({ threadStore: new InMemoryThreadStore(), ...extra }, async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
      return "ok";
    });
    await within(Promise.all(["v0", "v1", "v2"].map(id => app.run(id, "Question", { sessionId: "fir" }))));
    expect(maxActive).toBe(3);
  });

  it.each([{}, { threadMutations: false }])("mutual cross-session nesting does not hang (%o)", async extra => {
    const enteredA = Promise.withResolvers<void>(), enteredB = Promise.withResolvers<void>();
    const app = fixture({ threadStore: new InMemoryThreadStore(), ...extra }, async (request, self) => {
      const text = lastUserText(request);
      if (text === "Outer A") { enteredA.resolve(); await enteredB.promise; return (await self.run("bot", "Inner B", { sessionId: "beech" })).content; }
      if (text === "Outer B") { enteredB.resolve(); await enteredA.promise; return (await self.run("bot", "Inner A", { sessionId: "ash" })).content; }
      return `answer to ${text}`;
    });
    const [a, b] = await within(Promise.all([
      app.run("bot", "Outer A", { sessionId: "ash" }),
      app.run("bot", "Outer B", { sessionId: "beech" })
    ]));
    expect([a.content, b.content]).toEqual(["answer to Inner B", "answer to Inner A"]);
  });

  it("runs that wait for an active edit are released together, not as a chain of waiters", async () => {
    const { store, clearing, finish } = slowClearStore();
    let active = 0, maxActive = 0;
    const app = fixture({ threadStore: store }, async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
      return "ok";
    });
    const clear = app.session({ id: "fir" }).clear();
    await clearing.promise;
    const late = Array.from({ length: 20 }, () => app.run("bot", "Late", { sessionId: "fir" }));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(maxActive).toBe(0);
    finish.resolve();
    await within(Promise.all([clear, ...late]));
    expect(maxActive).toBe(20);
  });

  it("a nested run enters while a clear waits for its ancestor, and the clear runs after", async () => {
    const entered = Promise.withResolvers<void>(), queued = Promise.withResolvers<void>();
    const store = new InMemoryThreadStore();
    const app = fixture({ threadStore: store }, async (request, self) => {
      if (lastUserText(request) !== "Outer") return "inner answer";
      entered.resolve(); await queued.promise;
      return (await self.run("bot", "Inner", { sessionId: "fir" })).content;
    });
    const outer = app.run("bot", "Outer", { sessionId: "fir" });
    await entered.promise;
    const clear = app.session({ id: "fir" }).clear();
    queued.resolve();
    await within(Promise.all([outer, clear]));
    expect(await store.load("fir")).toEqual([]);
  });

  it("rejects an edit issued from inside a transcript-loading run instead of waiting", async () => {
    const app = fixture({ threadStore: new InMemoryThreadStore() }, async (request, self) => {
      if (lastUserText(request) !== "Outer") return "ok";
      await expect(self.session({ id: "ash" }).clear()).rejects.toThrow(/inside a transcript-loading session run/);
      return "edit refused";
    });
    expect((await within(app.run("bot", "Outer", { sessionId: "fir" }))).content).toBe("edit refused");
  });

  it("a clear scheduled from a run that has finished is not refused as nested", async () => {
    const store = new InMemoryThreadStore();
    const go = Promise.withResolvers<void>();
    let later!: Promise<void>;
    const app = fixture({ threadStore: store }, async (_request, self) => {
      later = go.promise.then(() => self.session({ id: "fir" }).clear());
      return "ok";
    });
    await within(app.run("bot", "Hi", { sessionId: "fir" }));
    expect(await store.load("fir")).toHaveLength(2);
    go.resolve();
    await within(later);
    expect(await store.load("fir")).toEqual([]);
  });

  it("a run started from a finished run's callback refuses a queued clear like a top-level run", async () => {
    const order: string[] = [];
    const go = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let late!: Promise<unknown>;
    const app = fixture({ threadStore: new InMemoryThreadStore() }, async (request, self) => {
      const text = lastUserText(request);
      order.push(`gen:${text}`);
      if (text === "A") late = go.promise.then(() => self.run("bot", "Late", { sessionId: "fir" }));
      if (text === "Hold") { entered.resolve(); await resume.promise; }
      return "ok";
    });
    await within(app.run("bot", "A", { sessionId: "fir" }));
    const hold = app.run("bot", "Hold", { sessionId: "fir" });
    await entered.promise;
    const clear = app.session({ id: "fir" }).clear().then(() => "cleared", (error: Error) => error.message);
    go.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    resume.resolve();
    const [, cleared] = await within(Promise.all([hold, clear, go.promise.then(() => late)]));
    expect(cleared).toMatch(/refused.*new transcript-loading run/);
    expect(order).toEqual(["gen:A", "gen:Hold", "gen:Late"]);
  });

  it("an aborted run waiting for an active edit rejects with its reason and frees the session", async () => {
    const { store, clearing, finish } = slowClearStore();
    const app = fixture({ threadStore: store }, async () => "ok");
    const clear = app.session({ id: "fir" }).clear();
    await clearing.promise;
    const controller = new AbortController();
    const waiting = app.run("bot", "Late", { sessionId: "fir", signal: controller.signal });
    controller.abort(new Error("caller cancelled"));
    await expect(waiting).rejects.toThrow("caller cancelled");
    finish.resolve();
    await within(clear);
    await app.run("bot", "After", { sessionId: "fir" });
    expect((await store.load("fir")).map(m => m.content)).toEqual(["After", "ok"]);
  });

  it("a run awaiting a same-session run from another async context does not hang behind a queued clear", async () => {
    const entered = Promise.withResolvers<void>(), queued = Promise.withResolvers<void>(), startB = Promise.withResolvers<void>();
    const store = new InMemoryThreadStore();
    let app!: OmegaApp;
    // The callback is registered at top level, so run B starts outside run A's async context.
    const b = startB.promise.then(() => app.run("bot", "B", { sessionId: "fir" }));
    app = fixture({ threadStore: store }, async request => {
      if (lastUserText(request) !== "A") return "b answer";
      entered.resolve(); await queued.promise;
      startB.resolve();
      return `A saw ${(await b).content}`;
    });
    const a = app.run("bot", "A", { sessionId: "fir" });
    await entered.promise;
    const clear = app.session({ id: "fir" }).clear().then(() => "cleared", (error: Error) => error.message);
    queued.resolve();
    const [result, cleared] = await within(Promise.all([a, clear]), 2000);
    expect(result.content).toBe("A saw b answer");
    expect(cleared).toMatch(/refused.*new transcript-loading run/);
    expect((await store.load("fir")).map(m => m.content)).toEqual(["B", "b answer", "A", "A saw b answer"]);
  }, 5000);

  it("bounds the edits queued on one session and refuses the rest with an error", async () => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const app = fixture({ threadStore: new InMemoryThreadStore() }, async request => {
      if (lastUserText(request) === "Hold") { entered.resolve(); await resume.promise; }
      return "ok";
    });
    const hold = app.run("bot", "Hold", { sessionId: "fir" });
    await entered.promise;
    const edits = Array.from({ length: 40 }, () => app.session({ id: "fir" }).clear().then(() => "cleared", (error: Error) => error.message));
    resume.resolve();
    await within(hold);
    const outcomes = await within(Promise.all(edits));
    expect(outcomes.filter(outcome => outcome === "cleared")).toHaveLength(32);
    expect(outcomes.slice(32)).toEqual(Array.from({ length: 8 }, () => expect.stringMatching(/queued on one session \(limit 32\)/)));
  }, 5000);
});
