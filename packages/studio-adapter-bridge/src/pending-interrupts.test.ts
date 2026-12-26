// Deterministic wire checks for the native HEAD pending-interrupt read; the SDK oracle is in the Python runner
// (test_langgraph_pending_interrupts.py). Local shapes keep BASE collectable: it must fail assertions, not imports.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeApp } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import * as protocol from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

type Result = { checkpointId: string | null; interruptIds: string[] } | { status: "unsupported" | "busy" | "invalid" | "failed" };
const parse = (protocol as unknown as { parsePendingInterrupts: (value: unknown) => Result }).parsePendingInterrupts;
const connection = { port: 12345, token: "fixture-token" };
const pending = (client: BridgeClient) => (client as unknown as { pendingInterrupts: (entry: string, thread: string) => Promise<Result> }).pendingInterrupts.bind(client);

describe("pending interrupts read (wire, deterministic)", () => {
  it("pending-parser accepts exactly checkpoint_id and string ids", () => {
    expect(parse({ checkpoint_id: "sdk-1", interrupts: [{ id: "a" }, { id: "b" }] })).toEqual({ checkpointId: "sdk-1", interruptIds: ["a", "b"] });
    expect(parse({ checkpoint_id: null, interrupts: [] })).toEqual({ checkpointId: null, interruptIds: [] });
    expect(parse({ checkpoint_id: "x", interrupts: Array.from({ length: 64 }, (_, i) => ({ id: `i${i}` })) })).toMatchObject({ checkpointId: "x" });
  });
  it("pending-parser refuses every other shape", () => {
    const bad: unknown[] = [
      null, [], "x", {}, { checkpoint_id: "x" }, { interrupts: [] }, { checkpoint_id: 1, interrupts: [] }, { checkpoint_id: "", interrupts: [] },
      { checkpoint_id: "x", interrupts: "a" }, { checkpoint_id: "x", interrupts: [{ id: 1 }] }, { checkpoint_id: "x", interrupts: [{ id: "a", value: 1 }] },
      { checkpoint_id: "x", interrupts: [{}] }, { checkpoint_id: "x", interrupts: ["a"] }, { checkpoint_id: "x", interrupts: [], extra: 1 },
      { checkpoint_id: "x", interrupts: Array.from({ length: 65 }, (_, i) => ({ id: `i${i}` })) },
      Object.create({ checkpoint_id: "x", interrupts: [] })
    ];
    for (const value of bad) expect(parse(value)).toEqual({ status: "invalid" });
  });
  it("pending-parser reads what stands beside them, each only in its one form", () => {
    const ids = { checkpoint_id: "x", interrupts: [{ id: "a" }] }, read = { checkpointId: "x", interruptIds: ["a"] };
    expect(parse({ ...ids, command_kept: true })).toEqual({ ...read, commandKept: true });
    expect(parse({ ...ids, edited_head: "y" })).toEqual({ ...read, editedHead: "y" });
    expect(parse({ ...ids, under_way: true })).toEqual({ ...read, underWay: true });
    expect(parse({ ...ids, under_way: true, command_kept: true })).toEqual({ ...read, underWay: true, commandKept: true });
    expect(parse({ ...ids, edited_head: "y", command_kept: true })).toEqual({ ...read, editedHead: "y", commandKept: true });
    for (const beside of [{ command_kept: false }, { edited_head: "" }, { edited_head: 1 }, { under_way: 1 }, { under_way: false, command_kept: true },
      { edited_head: "y", command_kept: 1 }, { edited_head: "y", extra: true }]) expect(parse({ ...ids, ...beside })).toEqual({ status: "invalid" });
  });
  it("pending-client posts entryId and thread_id and maps statuses", async () => {
    const calls: { url: string; body: unknown }[] = [];
    let reply: () => Response = () => Response.json({ checkpoint_id: "c1", interrupts: [{ id: "z" }, { id: "y" }] });
    const read = pending(new BridgeClient(connection, async (url, init) => { calls.push({ url: String(url), body: JSON.parse(String(init.body)) }); return reply(); }));
    expect(await read("graph", "t")).toEqual({ checkpointId: "c1", interruptIds: ["z", "y"] });
    expect(calls[0]!.url).toContain("/omega-bridge/v1/pending-interrupts");
    expect(calls[0]!.body).toEqual({ entryId: "graph", thread_id: "t" });
    reply = () => Response.json({ error: "thread_busy" }, { status: 409 });
    expect(await read("graph", "t")).toEqual({ status: "busy" });
    reply = () => Response.json({ error: "pending_interrupts_unsupported" }, { status: 409 });
    expect(await read("graph", "t")).toEqual({ status: "unsupported" });
    reply = () => Response.json({ checkpoint_id: 3, interrupts: [] });
    expect(await read("graph", "t")).toEqual({ status: "invalid" });
    reply = () => Response.json({ error: "boom" }, { status: 500 });
    expect(await read("graph", "t")).toEqual({ status: "failed" });
  });
  it("pending-describe keeps only the head-v1 capability", () => {
    const wire = (extra: object) => ({ protocol: protocol.BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" }, entries: [{ id: "g", framework: "langgraph", state: "native", ...extra }] });
    expect(protocol.parseDescription(wire({ pendingInterrupts: "head-v1" })).entries[0]).toHaveProperty("pendingInterrupts", "head-v1");
    expect(protocol.parseDescription(wire({})).entries[0]).not.toHaveProperty("pendingInterrupts");
    expect(() => protocol.parseDescription(wire({ pendingInterrupts: "head-v2" }))).toThrow(protocol.BridgeProtocolError);
  });
  it("pending-app readBridgePendingInterrupts needs the capability, not checkpointReplay", async () => {
    const sent: unknown[] = [];
    const client = new BridgeClient(connection, async (_url, init) => { sent.push(JSON.parse(String(init.body)));
      return Response.json({ checkpoint_id: "c1", interrupts: [{ id: "a" }] }); });
    const make = (extra: object) => {
      const entry = { ...protocol.parseDescription({ protocol: protocol.BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" },
        entries: [{ id: "graph", framework: "langgraph", state: "native", ...extra }] }).entries[0]! };
      return bridgeApp({ entry, client, threads: new BridgeThreadStore("/tmp/pending-unused", "graph"), hidden: [], lastLine: () => "" }, bridgeWorkflow(entry)) as unknown as
        { readBridgePendingInterrupts: (thread: string) => Promise<Result> };
    };
    expect(await make({ pendingInterrupts: "head-v1" }).readBridgePendingInterrupts("t")).toEqual({ checkpointId: "c1", interruptIds: ["a"] });
    expect(sent[0]).toEqual({ entryId: "graph", thread_id: "t" });
    expect(await make({}).readBridgePendingInterrupts("t")).toEqual({ status: "unsupported" });
    expect(sent).toHaveLength(1);
  });
  it("pending-kind workflow metadata carries bridgePendingInterrupts only when described", () => {
    const wire = (extra: object) => protocol.parseDescription({ protocol: protocol.BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" },
      entries: [{ id: "g", framework: "langgraph", state: "native", ...extra }] }).entries[0]!;
    expect(bridgeWorkflow(wire({ pendingInterrupts: "head-v1" })).metadata).toMatchObject({ bridgePendingInterrupts: "head-v1" });
    expect(bridgeWorkflow(wire({ checkpointReplay: "idle-root-sdk-v1" })).metadata).not.toHaveProperty("bridgePendingInterrupts");
  });
  it("workflow metadata carries bridgeCommandInput only when the entry describes commandInput", () => {
    const wire = (extra: object) => protocol.parseDescription({ protocol: protocol.BRIDGE_PROTOCOL, agent: { language: "python", version: "3.12.3" },
      entries: [{ id: "g", framework: "langgraph", state: "native", ...extra }] }).entries[0]!;
    expect(bridgeWorkflow(wire({ commandInput: "send-pairs-v1" })).metadata).toMatchObject({ bridgeCommandInput: "send-pairs-v1" });
    expect(bridgeWorkflow(wire({})).metadata).not.toHaveProperty("bridgeCommandInput");
  });
});
