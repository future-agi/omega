import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  filterModelRoutePolicyRecords,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type ModelRoutePolicyRecord,
  type ModelRoutePolicyRecordFilter,
  type ModelRoutePolicyStore
} from "./index.js";

class NamedProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  constructor(readonly id: string) {}
  async generate(): Promise<ModelResponse> {
    return { content: `from:${this.id}` };
  }
}

const agent: AgentSpec = { id: "routed", name: "Routed", instructions: "respond", model: "router-x" };

function record(status: string, updatedAt: string, version: number): ModelRoutePolicyRecord {
  return {
    id: `rec-${version}`,
    policyId: "p1",
    routerId: "router-x",
    version,
    status,
    updatedAt,
    routePriorities: [{ providerId: "backup", priority: 10 }]
  } as unknown as ModelRoutePolicyRecord;
}

/** A store over a fixed list, filtered and ordered the way the built-in stores do it. */
function storeOf(records: ModelRoutePolicyRecord[]): ModelRoutePolicyStore {
  return {
    latest: async (filter?: ModelRoutePolicyRecordFilter | string) => filterModelRoutePolicyRecords(records, filter)[0]
  } as unknown as ModelRoutePolicyStore;
}

async function answer(records: ModelRoutePolicyRecord[]): Promise<string> {
  const providers = new ProviderRegistry().register(new NamedProvider("router-x")).register(new NamedProvider("backup"));
  const output = await new OmegaRuntime({ providers, routePolicyStore: storeOf(records) }).run(agent, { input: "hi" });
  return String(output.content);
}

describe("route policy selection", () => {
  it("a newer candidate record does not stop the promoted one from applying", async () => {
    expect(await answer([
      record("promoted", "2026-09-01T00:00:00.000Z", 1),
      record("candidate", "2026-09-02T00:00:00.000Z", 2)
    ])).toBe("from:backup");
  });

  it("a promoted record that was retired by a rollback no longer applies", async () => {
    expect(await answer([record("retired", "2026-09-03T00:00:00.000Z", 1)])).toBe("from:router-x");
  });
});
