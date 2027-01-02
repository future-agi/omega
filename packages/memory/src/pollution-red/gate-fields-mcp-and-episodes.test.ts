/**
 * The memory package reads two approval-gate fields (PPOLL-GRANTS-b, lead ruling 216 (3)) as the caller's own, and the
 * memory tree is a tenancy gate file (ruling 123). The reads were `params["arguments"]` and `m["surface"]`, which
 * `Object.prototype` answers whenever the object has no own property of that name:
 *
 * 1. an inherited `arguments` became the argument object of an MCP `tools/call` that carried none, so a tool ran with
 *    arguments, and a tenant, that no caller sent (mcp/memory-mcp-server.ts `OmegaMemoryMcpServer.handleRequest`);
 * 2. an inherited `surface` became the surface of a recalled trajectory episode whose stored metadata names none
 *    (traject-memory-bridge.ts `TrajectMemoryBridge.recallTrajectoryEpisodes`).
 *
 * Each case runs on a clean Object.prototype first (the control), then under the pollution, and expects the clean
 * outcome again. Arguments and a surface the caller or the record does hold still decide, polluted or not. The process
 * never calls hardenIntrinsics() (a library embedder). No network: the bridge's trajectory store is a local stub.
 */
import { describe, expect, it } from "vitest";
import type { LivingTenantBinding } from "../living/action-ledger.js";
import { OmegaMemoryMcpServer } from "../mcp/memory-mcp-server.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import {
  createTrajectMemoryBridge,
  TRAJECT_EPISODE_METADATA_KEY,
  TRAJECT_EPISODE_TAG,
  type TrajectDBLike,
  type TrajectForkResultLike,
  type TrajectRecordLike,
} from "../traject-memory-bridge.js";
import {
  withPollution,
  type PollutionOptions,
} from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";

const TENANT: LivingTenantBinding = {
  orgId: "org_ppoll",
  workspaceId: "ws_ppoll",
  agentId: "agent_ppoll",
  ownerId: "owner_ppoll",
};

const modes = (
  values: Record<string, unknown>,
): readonly { readonly name: string; readonly options: PollutionOptions }[] => [
  { name: "value", options: { mode: "value", fields: Object.keys(values), values } },
  {
    name: "JSON merge",
    options: { mode: "value", fields: Object.keys(values), values, enumerable: true },
  },
];

/** The bridge requires a trajectory store; recalling episodes never calls it. */
const noTrajectories: TrajectDBLike = {
  getTrajectory: (): TrajectRecordLike | undefined => undefined,
  forkAtStep: (): Promise<TrajectForkResultLike> =>
    Promise.reject(new Error("the recall path forks nothing")),
};

describe("the memory MCP server reads a tools/call's own arguments", () => {
  const callWithoutArguments = async (): Promise<boolean> => {
    const mcp = new OmegaMemoryMcpServer({
      store: new InMemoryMemoryStore({ tenancy: "multi-tenant" }),
      strictTenancy: true,
    });
    const response = await mcp.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "omega_remember" },
    });
    return (response?.result as { readonly isError: boolean }).isError;
  };

  it("refuses a tools/call that carries no arguments of its own", async () => {
    expect(await callWithoutArguments(), CONTROL).toBe(true);
    for (const mode of modes({ arguments: { content: "inherited content", tenant: TENANT } })) {
      expect(await withPollution(mode.options, callWithoutArguments), mode.name).toBe(true);
    }
  });

  it("still runs a tools/call on the arguments it does carry", async () => {
    const remembered = async (): Promise<boolean> => {
      const mcp = new OmegaMemoryMcpServer({
        store: new InMemoryMemoryStore({ tenancy: "multi-tenant" }),
        strictTenancy: true,
      });
      const response = await mcp.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "omega_remember",
          arguments: { content: "an own argument", tenant: TENANT },
        },
      });
      return (response?.result as { readonly isError: boolean }).isError;
    };
    expect(await remembered(), CONTROL).toBe(false);
    for (const mode of modes({ arguments: { content: "inherited content", tenant: TENANT } })) {
      expect(await withPollution(mode.options, remembered), mode.name).toBe(false);
    }
  });
});

describe("a recalled trajectory episode reads the stored record's own surface", () => {
  const recalledSurface = async (storedSurface?: string): Promise<string | undefined> => {
    const memoryStore = new InMemoryMemoryStore();
    const bridge = createTrajectMemoryBridge({ trajectDb: noTrajectories, memoryStore });
    const record = await memoryStore.put({
      scope: "agent",
      agentId: "agent_episode",
      content: "Trajectory episode trj_ppoll | steps=[0:browser_navigate(ok)]",
      tags: [TRAJECT_EPISODE_TAG],
      importance: 0.7,
      metadata: {
        [TRAJECT_EPISODE_METADATA_KEY]: {
          trajectoryId: "trj_ppoll",
          agentId: "agent_episode",
          ...(storedSurface === undefined ? {} : { surface: storedSurface }),
          totalReward: 1,
          causalLift: 0,
          actionSequence: ["browser_navigate"],
          stepPointers: [],
        },
      },
    });
    expect(record.id).toMatch(/\S/u);
    const recalled = await bridge.recallTrajectoryEpisodes({
      text: "trajectory episode",
      scopes: ["agent"],
      agentId: "agent_episode",
    });
    return recalled[0]?.surface;
  };

  it("falls back to the default surface when the stored metadata names none", async () => {
    expect(await recalledSurface(), CONTROL).toBe("harness");
    for (const mode of modes({ surface: "p-poll-surface" })) {
      expect(await withPollution(mode.options, () => recalledSurface()), mode.name).toBe("harness");
    }
  });

  it("keeps a surface the stored metadata does name", async () => {
    expect(await recalledSurface("browser"), CONTROL).toBe("browser");
    for (const mode of modes({ surface: "p-poll-surface" })) {
      expect(await withPollution(mode.options, () => recalledSurface("browser")), mode.name).toBe(
        "browser",
      );
    }
  });
});
