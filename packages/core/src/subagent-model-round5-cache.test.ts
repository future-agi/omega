import { expect, it, vi } from "vitest";

import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { InMemorySemanticResponseCache, withSemanticResponseCache } from "./semantic-response-cache.js";
import {
  adapter, ANSWER, context, delegate, delegatingRoot, fixtureTool, hasToolResult, modelProbe, nestedInput,
  PIN, pinFields, result, toolCall,
} from "./subagent-model-round5.fixture.js";
import type { ModelResponse, TraceEvent } from "./types.js";

async function cachedMember(kind: "exact" | "semantic", declaration: "accessor" | "plain" | "absent") {
  class WireResponse {
    readonly #servedModel = PIN.modelId;
    readonly self = this;
    get model() { return this.#servedModel; }
  }
  const raw = declaration === "accessor" ? new WireResponse() : declaration === "plain" ? { model: PIN.modelId } : {};
  const root = delegatingRoot();
  const probeId = "cache-probe";
  const member = adapter("member-adapter", PIN, (request) => request.agent.id === probeId ? { ...ANSWER, raw }
    : hasToolResult(request) ? ANSWER : toolCall("probe_cache"));
  const provider = kind === "exact"
    ? withModelResponseCache(member.provider, new InMemoryModelResponseCache())
    : withSemanticResponseCache(member.provider, new InMemorySemanticResponseCache(), {
      embedder: { id: "fixture-embedder", embed: async () => [1, 0] }, namespace: "member-cache", scope: "shared",
    });
  const events: TraceEvent[] = [];
  const responses: ModelResponse[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, resolveModelProvider: () => provider,
    trace: { record: (event) => { events.push(event); } },
    buildTools: (facade, _spec, _ctx, runtime) => [
      delegate(runtime, { ...nestedInput, toolNames: ["probe_cache"] }),
      fixtureTool("probe_cache", async () => {
        const request = modelProbe(facade, probeId);
        responses.push(await facade.generate(request));
        responses.push(await facade.generate(request));
        return { read: true };
      }),
    ],
  }).executeTask(await context(pinFields("fixed")));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(member.generate.mock.calls.filter(([request]) => request.agent.id === probeId)).toHaveLength(1);
  expect(responses.map(({ content }) => content)).toEqual([ANSWER.content, ANSWER.content]);
  const served = events.filter(({ kind: eventKind }) => eventKind === "model.subagent.served");
  expect(served.slice(1, 3).map(({ data }) => data?.["modelId"])).toEqual([PIN.modelId, PIN.modelId]);
  const cachedRaw = responses[1]?.raw as { self?: unknown };
  expect(cachedRaw).not.toBe(raw);
  if (declaration === "accessor") expect(cachedRaw.self).toBe(cachedRaw);
  if (declaration === "absent") expect(Object.hasOwn(cachedRaw, "model")).toBe(false);
  return responses.map(({ raw }) => (raw as { model?: unknown } | undefined)?.model);
}

it.each(["exact", "semantic"] as const)("(4) %s cache hits preserve an accessor-declared serving model", async (kind) => {
  expect(await cachedMember(kind, "accessor")).toEqual([PIN.modelId, PIN.modelId]);
});

it.each(["exact", "semantic"] as const)("(4) guard: %s cache hits preserve a plain reported model and do not infer one for an undeclared response", async (kind) => {
  expect(await cachedMember(kind, "plain")).toEqual([PIN.modelId, PIN.modelId]);
  expect(await cachedMember(kind, "absent")).toEqual([undefined, undefined]);
});

it("(4) guard: the cache does not copy a model from Object.prototype", async () => {
  const cache = new InMemoryModelResponseCache();
  const inherited = vi.fn(() => PIN.modelId);
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "model");
  let hit: ModelResponse | undefined;
  try {
    Object.defineProperty(Object.prototype, "model", { configurable: true, get: inherited });
    await cache.set("response", { ...ANSWER, raw: {} });
    hit = await cache.get("response");
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "model");
    else Object.defineProperty(Object.prototype, "model", previous);
  }
  expect(hit?.raw).toEqual({});
  expect(Object.hasOwn(hit?.raw as object, "model")).toBe(false);
  expect(inherited).not.toHaveBeenCalled();
});

it("(4) a reported model getter that throws leaves the cached response undeclared", async () => {
  class SdkResponse {
    get model(): string { throw new Error("SDK model unavailable"); }
  }
  const cache = new InMemoryModelResponseCache();
  const raw = Object.freeze(new SdkResponse());
  await cache.set("response", { ...ANSWER, raw });
  const hit = await cache.get("response");
  expect(hit?.content).toBe(ANSWER.content);
  expect(Object.hasOwn(hit?.raw as object, "model")).toBe(false);
});
