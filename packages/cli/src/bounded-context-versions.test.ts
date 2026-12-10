import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  InMemoryContextVersionRegistry,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  type RunOutput
} from "@omega/core";
import { BoundedContextVersionRegistry } from "./bounded-context-versions.js";

const agent = { id: "helper", name: "Helper", instructions: "Answer.", model: "echo" } as const;

function runtimeWith(contextVersions: BoundedContextVersionRegistry): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    memory: new InMemoryMemoryStore(),
    trace: new InMemoryTraceSink(),
    contextVersions
  });
}

describe("BoundedContextVersionRegistry", () => {
  it("keeps the newest maxRecords context versions and evicts the oldest first", async () => {
    const registry = new BoundedContextVersionRegistry(2);
    const runtime = runtimeWith(registry);
    const runs: RunOutput[] = [];
    for (const input of ["one", "two", "three"]) runs.push(await runtime.run(agent, { input }));

    const kept = await registry.list();
    expect(kept.map((record) => record.traceId).sort()).toEqual([runs[1]!.traceId, runs[2]!.traceId].sort());
    expect(await registry.list({ traceId: runs[0]!.traceId })).toEqual([]);
    // `latest` orders as core's registry does (capture time, then id; runs in one millisecond tie).
    const unbounded = new InMemoryContextVersionRegistry();
    for (const record of kept) await unbounded.save(record);
    expect(await registry.latest()).toEqual(await unbounded.latest());
    const newest = kept.find((record) => record.traceId === runs[2]!.traceId)!;
    expect(await registry.get(newest.id)).toEqual(newest);
  });

  it("still gives each run its checkpoint event and its contextVersion metadata", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      memory: new InMemoryMemoryStore(),
      trace,
      contextVersions: new BoundedContextVersionRegistry(1)
    });
    const output = await runtime.run(agent, { input: "one" });
    expect(output.metadata?.contextVersion).toBeDefined();
    expect(trace.events.some((event) => event.kind === "run.checkpointed" && event.data.checkpointKind === "context_version")).toBe(true);
  });

  it("refuses a bound that is not a positive whole number", () => {
    expect(() => new BoundedContextVersionRegistry(0)).toThrow(/positive whole number/);
    expect(() => new BoundedContextVersionRegistry(1.5)).toThrow(/positive whole number/);
  });
});
