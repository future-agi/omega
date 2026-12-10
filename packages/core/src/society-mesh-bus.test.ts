import { describe, expect, it } from "vitest";
import {
  createSocietyMeshBus,
  renderMeshInbox,
  meshBusLogToJson,
  OMEGA_SOCIETY_MESH_BUS_PROTOCOL,
} from "./society-mesh-bus.js";

// Deterministic ports for every test (no Date.now / Math.random).
function det() {
  let n = 0;
  return { nowIso: () => `2026-06-17T00:00:0${Math.min(9, n)}.000Z`, idGen: () => `m-${(n += 1)}` };
}

describe("society mesh bus — OPEN any→any by default", () => {
  it("delivers a message to any recipient with no lease required (open mesh)", () => {
    const bus = createSocietyMeshBus({ roster: ["a", "b", "c"], ...det() });
    const msg = bus.send("a", "c", "hello c");
    expect(msg.blocked).toBe(false);
    expect(bus.inbox("c").map((m) => m.content)).toEqual(["hello c"]);
    expect(bus.inbox("b")).toEqual([]); // not addressed to b
  });

  it("fires the live hook for delivered messages only", () => {
    const seen: string[] = [];
    const bus = createSocietyMeshBus({
      roster: ["a", "b"],
      restrict: (_from, to) => (to === "blocked-peer" ? "not on this channel" : undefined),
      onDelivered: (message) => seen.push(`${message.from}->${message.to}:${message.content}`),
      ...det(),
    });

    bus.send("a", "b", "hi");
    bus.send("a", "blocked-peer", "nope");

    expect(seen).toEqual(["a->b:hi"]);
  });

  it("any→any: every pair is allowed when there is no restriction", () => {
    const bus = createSocietyMeshBus({ roster: ["a", "b"], ...det() });
    bus.send("a", "b", "1");
    bus.send("b", "a", "2");
    expect(bus.stats()).toMatchObject({ delivered: 2, blocked: 0 });
  });

  it("marks a cross-node send (explicit hint from the runtime) and counts it", () => {
    const bus = createSocietyMeshBus({ roster: ["a", "b"], ...det() });
    const m = bus.send("a", "b", "cross", { nodeFrom: "nodeA", crossNode: true });
    expect(m.crossNode).toBe(true);
    expect(m.nodeFrom).toBe("nodeA");
    expect(bus.stats().crossNode).toBe(1);
  });

  it("infers cross-node from a nodeOf map when no explicit hint is given", () => {
    const nodeOf = (id: string) => (id === "a" ? "n1" : "n2");
    const bus = createSocietyMeshBus({ roster: ["a", "b"], nodeOf, ...det() });
    expect(bus.send("a", "b", "x").crossNode).toBe(true);
    expect(bus.send("a", "a", "self").crossNode).toBe(false);
  });
});

describe("society mesh bus — lease-as-FILTER (blocks, never required to allow)", () => {
  it("a restriction BLOCKS a specific channel; the attempt is recorded, not delivered", () => {
    const bus = createSocietyMeshBus({
      roster: ["a", "b", "x"],
      restrict: (from, to) => (from === "a" && to === "x" ? "tenant isolation: a↛x" : undefined),
      ...det(),
    });
    const blocked = bus.send("a", "x", "secret");
    expect(blocked.blocked).toBe(true);
    expect(blocked.blockedReason).toContain("tenant isolation");
    expect(bus.inbox("x")).toEqual([]); // blocked message never reaches the inbox
    // A non-restricted channel still flows freely.
    expect(bus.send("a", "b", "ok").blocked).toBe(false);
    expect(bus.inbox("b").map((m) => m.content)).toEqual(["ok"]);
    expect(bus.stats()).toMatchObject({ delivered: 1, blocked: 1 });
  });

  it("the full log retains BOTH delivered and blocked messages for audit/proof", () => {
    const bus = createSocietyMeshBus({ roster: ["a", "b"], restrict: () => "deny all", ...det() });
    bus.send("a", "b", "1");
    bus.send("b", "a", "2");
    expect(bus.log()).toHaveLength(2);
    expect(bus.log().every((m) => m.blocked)).toBe(true);
    expect(bus.inbox("a")).toEqual([]);
    expect(bus.inbox("b")).toEqual([]);
  });
});

describe("society mesh bus — roster + rendering + determinism", () => {
  it("registers newly-staffed agents and tracks the roster", () => {
    const bus = createSocietyMeshBus({ roster: ["a"], ...det() });
    bus.register(["b", "c"]);
    bus.send("a", "d", "x"); // sender/recipient auto-registered too
    expect(new Set(bus.roster())).toEqual(new Set(["a", "b", "c", "d"]));
  });

  it("renderMeshInbox produces a peer-context block (and empty for an empty inbox)", () => {
    const bus = createSocietyMeshBus({ roster: ["a", "b"], ...det() });
    expect(renderMeshInbox(bus.inbox("b"))).toBe("");
    bus.send("a", "b", "use my parser", { crossNode: true });
    const block = renderMeshInbox(bus.inbox("b"));
    expect(block).toContain("Messages from peers");
    expect(block).toContain("a (other team): use my parser");
  });

  it("meshBusLogToJson carries the protocol stamp + stats + truncated messages", () => {
    const bus = createSocietyMeshBus({ roster: ["a", "b"], ...det() });
    bus.send("a", "b", "hi");
    const json = meshBusLogToJson(bus);
    expect(json.protocol).toBe(OMEGA_SOCIETY_MESH_BUS_PROTOCOL);
    expect((json.stats as { delivered: number }).delivered).toBe(1);
  });

  it("identical ports ⇒ byte-identical log (deterministic)", () => {
    const run = () => {
      const bus = createSocietyMeshBus({ roster: ["a", "b"], ...det() });
      bus.send("a", "b", "x", { crossNode: true });
      bus.send("b", "a", "y");
      return JSON.stringify(bus.log());
    };
    expect(run()).toEqual(run());
  });
});
