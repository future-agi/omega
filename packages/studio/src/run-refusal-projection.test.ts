import { expect, it } from "vitest";
import { agent, agentStep, defineWorkflow, OmegaRuntime, ProviderRegistry } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const token = "studio_unit_test_token_00000000000000000000";

it("join publishes the core refusal even without step history; legacy and cancelled records cannot infer it from metadata", async () => {
  const model = scriptedModel({ id: "local", turns: ["unused"] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const helper = agent({ id: "keeper", name: "Keeper", model: model.id, instructions: "Help", guardrails: [
    { id: "review", description: "Needs review", severity: "block", stages: ["input"], check: () => ({ action: "block", reason: "review required" }) }
  ] });
  const { workflow } = defineWorkflow({ name: "Review", steps: [agentStep("answer", helper, { inline: true })] });
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  const server = await startStudioServer({ token, fixture: { workflow, runnerOptions: { runtime } }, devStore });
  try {
    const client = new StudioClient({ baseUrl: server.url, token });
    const metadata = { refusal: { kind: "setup" }, privateField: "not published", a2aTask: { label: "review" } };
    const accepted = await client.run({ input: "hello", metadata });
    const record = (await devStore.runs.get(accepted.id))!;
    expect(record.run.metadata?.refusal).toEqual({ kind: "policy" });
    expect(record.input.metadata).toMatchObject(metadata);
    expect((await client.join(record.id)).metadata).toEqual({ a2aTask: metadata.a2aTask, refusal: { kind: "policy" } });

    // Project a record with no step or event history; provenance belongs to the terminal result, not a scan of either list.
    const compact = { ...record.run, id: "compact", steps: [], checkpoints: [] };
    await devStore.runs.save({ workflow, input: record.input, run: compact });
    expect((await client.join(compact.id)).metadata).toEqual({ refusal: { kind: "policy" } });

    // Older store writers could copy arbitrary metadata to either bag. Nothing else in this record proves a refusal.
    const legacy = { id: "legacy", workflowId: workflow.id, traceId: "legacy", startedAt: compact.startedAt, endedAt: compact.endedAt,
      status: "failed" as const, supersteps: 0, steps: [], checkpoints: [], output: null, metadata };
    await devStore.runs.save({ workflow, input: record.input, run: legacy, metadata: { refusal: metadata.refusal, other: 1 } });
    expect((await client.join(legacy.id)).metadata).toEqual({ other: 1 });

    // Studio's cancelled index takes precedence over even a genuinely refused failed core result.
    devStore.index.start({ id: compact.id, workflowId: workflow.id, traceId: compact.traceId, executionId: compact.id,
      createdAt: record.createdAt, startedAt: record.startedAt, workflow, input: record.input, steps: [], checkpoints: [], status: "cancelled" }, undefined);
    const cancelled = await client.join(compact.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.metadata?.refusal).toBeUndefined();
  } finally { await server.close(); devStore.close(); }
});
