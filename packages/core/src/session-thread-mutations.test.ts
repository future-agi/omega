import { describe, expect, it } from "vitest";
import { agent, createOmega, type OmegaAppOptions } from "./framework.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import type { ModelProvider, ModelRequest } from "./types.js";

function fixture(options: OmegaAppOptions, generate?: (request: ModelRequest) => Promise<void>) {
  const sizes: number[] = [];
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(request) {
      sizes.push(request.messages.filter(m => m.role !== "system").length);
      await generate?.(request);
      return { content: '{"answer":1}' };
    }
  };
  return { sizes, app: createOmega(Object.assign(options, { providers: [provider], agents: [
    agent({ id: "bot", name: "Bot", model: provider.id, instructions: "Reply.", memory: false, tools: [] })
  ] })) };
}

describe("session transcript mutations", () => {
  it.each([true, false])("assembled model context across two sessions, enabled=%s", async enabled => {
    const { app, sizes } = fixture({ threadStore: new InMemoryThreadStore(), ...(enabled ? {} : { threadMutations: false }) });
    const a = app.session({ id: "fir" }), b = app.session({ id: "alder" });
    await a.run("First"); await b.run("Separate"); await a.run("Draft");
    if (enabled) expect((await a.rewind(2)).map(m => m.role)).toEqual(["user", "assistant"]);
    else await expect(a.rewind(2)).rejects.toThrow(/disabled/i);
    await a.run("Correction");
    if (enabled) await a.clear();
    else await expect(a.clear()).rejects.toThrow(/disabled/i);
    await a.run("Continue"); await b.run("Independent");
    expect(sizes).toEqual(enabled ? [1, 1, 3, 3, 1, 3] : [1, 1, 3, 5, 7, 3]);
  });

  it("requires configured capabilities and validates counts", async () => {
    for (const options of [{}, { threadStore: { load: async () => [], append: async () => {} } }]) {
      const session = fixture(options).app.session();
      await expect(session.clear()).rejects.toThrow(/store.*clear/i);
      await expect(session.rewind(1)).rejects.toThrow(/store.*popLast/i);
    }
    const session = fixture({ threadStore: new InMemoryThreadStore() }).app.session();
    await expect(session.rewind(0.5)).rejects.toThrow(RangeError);
  });

  it("only an own data option disables mutations", async () => {
    const accessor = Object.defineProperty({}, "threadMutations", { enumerable: true, get() { throw Error("getter ran"); } });
    for (const options of [Object.create({ threadMutations: false }), accessor]) {
      await fixture(Object.assign(options, { threadStore: new InMemoryThreadStore() })).app.session().clear();
    }
  });

  it("queues a clear behind a structured run, but not another session", async () => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const store = new InMemoryThreadStore();
    const { app, sizes } = fixture({ threadStore: store }, async request => {
      if (request.messages.at(-1)?.content === "Hold") { entered.resolve(); await resume.promise; }
    });
    const session = app.session({ id: "fir" });
    const first = app.runJson("Hold", { sessionId: "fir", output: { type: "object" } });
    await entered.promise;
    const clear = app.session({ id: "fir" }).clear();
    try { await app.session({ id: "alder" }).run("Separate"); } finally { resume.resolve(); }
    await Promise.all([first, clear]);
    await session.run("After");
    expect(sizes).toEqual([1, 1, 1]);
    expect((await store.load("fir")).map(m => m.content)).toEqual(["After", '{"answer":1}']);
  });

  it("a top-level run on the session refuses a clear queued behind a structured run", async () => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const store = new InMemoryThreadStore();
    const { app } = fixture({ threadStore: store }, async request => {
      if (request.messages.at(-1)?.content === "Hold") { entered.resolve(); await resume.promise; }
    });
    const first = app.runJson("Hold", { sessionId: "fir", output: { type: "object" } });
    await entered.promise;
    const clear = app.session({ id: "fir" }).clear();
    const next = app.session({ id: "fir" }).run("After");
    await expect(clear).rejects.toThrow(/refused: a new transcript-loading run/);
    resume.resolve();
    await Promise.all([first, next]);
    expect((await store.load("fir")).map(m => m.content).sort()).toEqual(["After", "Hold", '{"answer":1}', '{"answer":1}'].sort());
  });
});
