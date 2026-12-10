import { expect, it } from "vitest";

import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import { verifyManagedRoutingModel } from "./harness-os/managed/model-routing.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import {
  adapter, ANSWER, buildDelegation, context, delegatingRoot, hasToolResult, isMember, OTHER, PIN, pinFields,
  PIN_MODES, result, ROOT, routing, toolCall,
} from "./subagent-model-round5.fixture.js";
import type { ModelProvider } from "./types.js";

it.each(PIN_MODES)("(2) %s strict routing admits an opaque adapter and records the configured model", async (mode) => {
  const implicit = mode === "allowed-list implicit";
  const root = delegatingRoot();
  const opaque = adapter("resolved-adapter", undefined, (request) => isMember(request) || hasToolResult(request)
    ? ANSWER : toolCall("fixture_delegate"));
  const selected = implicit ? ROOT : PIN;
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, routing: routing(root.provider, ROOT.modelId), buildTools: buildDelegation,
    resolveModelProvider: () => ({ provider: opaque.provider, routing: routing(opaque.provider, selected.modelId) }),
  }).executeTask(await context({
    ...pinFields(mode), ...(implicit ? { model: { execution: { ref: ROOT } } } : {}),
  }, true));

  const taskResult = result(outcome);
  expect(outcome.kind, taskResult.failureReason).toBe("completed");
  const receipt = implicit ? taskResult.modelRoutingReceipt : taskResult.subagentModelRoutingReceipt;
  expect(receipt).toMatchObject({ model: selected.modelId, providerId: opaque.provider.id });
  expect(opaque.generate.mock.calls.filter(([request]) => isMember(request))).toHaveLength(1);
  expect(opaque.generate).toHaveBeenCalledTimes(implicit ? 3 : 1);
  expect(root.generate).toHaveBeenCalledTimes(implicit ? 0 : 2);
});

it("(2) strict root routing records the configured model for an opaque adapter without a member pin", async () => {
  const root = adapter("root-adapter", undefined);
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, routing: routing(root.provider, ROOT.modelId), buildTools: () => [],
  }).executeTask(await context({}, true));

  const taskResult = result(outcome);
  expect(outcome.kind, taskResult.failureReason).toBe("completed");
  expect(taskResult.modelRoutingReceipt).toMatchObject({ model: ROOT.modelId, providerId: root.provider.id });
  expect(root.generate).toHaveBeenCalledTimes(1);
});

it("(2) strict routing verification returns the configured identity when no model is declared", () => {
  expect(verifyManagedRoutingModel(PIN.modelId, undefined)).toBe(PIN.modelId);
});

it("(2) guard: a different declaration keeps the strict routing reason model_mismatch", async () => {
  await expect(Promise.resolve().then(() => verifyManagedRoutingModel(PIN.modelId, OTHER.modelId))).rejects.toMatchObject({
    code: "budget_exceeded", details: { routingCode: "model_mismatch" },
  });
});

it("(2) guard: strict routing rejects a different declared route under the same adapter id", async () => {
  const root = delegatingRoot();
  const member = adapter("member-adapter", OTHER);
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, routing: routing(root.provider, ROOT.modelId), buildTools: buildDelegation,
    resolveModelProvider: () => ({ provider: member.provider, routing: routing(member.provider, PIN.modelId) }),
  }).executeTask(await context(pinFields("fixed"), true));

  const taskResult = result(outcome);
  expect(taskResult.subagentModelRoutingReceipt).toBeUndefined();
  expect(root.generate).not.toHaveBeenCalled();
  expect(member.generate).not.toHaveBeenCalled();
  expect(outcome.kind).toBe("failed");
  expect(taskResult.failureCode).toBe("budget_exceeded");
  expect(taskResult.failureReason).toMatch(/does not match.*declared/i);
});

it("(2) strict routing prefers the canonical route declaration over the wire request model", async () => {
  const root = delegatingRoot();
  const member = adapter("member-adapter", PIN);
  const provider: ModelProvider = { ...member.provider, requestModel: OTHER.modelId };
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, routing: routing(root.provider, ROOT.modelId), buildTools: buildDelegation,
    resolveModelProvider: () => ({ provider, routing: routing(provider, PIN.modelId) }),
  }).executeTask(await context(pinFields("fixed"), true));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(member.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).subagentModelRoutingReceipt?.model).toBe(PIN.modelId);
});

it.each(["direct cache", "plain layer over cache"] as const)("(2) guard: strict routing accepts a declared adapter through a %s", async (layer) => {
  const root = adapter("root-adapter", ROOT);
  const cached = withModelResponseCache(root.provider, new InMemoryModelResponseCache());
  const provider: ModelProvider = layer === "direct cache" ? cached : Object.create(cached);
  const outcome = await createAgentLoopExecutor({ provider, routing: routing(provider, ROOT.modelId), buildTools: () => [] })
    .executeTask(await context({}, true));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(root.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).modelRoutingReceipt?.model).toBe(ROOT.modelId);
});

it.each(["route", "requestModel"] as const)("(2) guard: a cached strict member may declare the selected model via %s", async (declaration) => {
  const root = delegatingRoot();
  const member = adapter("member-adapter", declaration === "route" ? PIN : undefined);
  const physical: ModelProvider = declaration === "route" ? member.provider : { ...member.provider, requestModel: PIN.modelId };
  const cached = withModelResponseCache(physical, new InMemoryModelResponseCache());
  const provider: ModelProvider = Object.create(cached);
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, routing: routing(root.provider, ROOT.modelId), buildTools: buildDelegation,
    resolveModelProvider: () => ({ provider, routing: routing(provider, PIN.modelId) }),
  }).executeTask(await context(pinFields("fixed"), true));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(member.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).subagentModelRoutingReceipt?.model).toBe(PIN.modelId);
  expect(result(outcome).subagentModel).toEqual({ providerId: PIN.providerId, modelId: PIN.modelId, policy: "fixed" });
});

it("(2) guard: a non-strict per-run route accepts an opaque adapter without a member pin", async () => {
  const root = adapter("root-adapter", ROOT);
  const selected = adapter("override-adapter", undefined);
  const outcome = await createAgentLoopExecutor({ provider: root.provider, resolveModelProvider: () => selected.provider, buildTools: () => [] })
    .executeTask(await context({ model: { execution: { ref: PIN } } }));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(root.generate).not.toHaveBeenCalled();
  expect(selected.generate).toHaveBeenCalledTimes(1);
  expect(result(outcome).model).toEqual({ providerId: PIN.providerId, modelId: PIN.modelId, layer: "call" });
});
