// A marked breakpoint frame may also name the namespace of the graph that paused (`ns`) and every node of that superstep
// the breakpoint matched (`nodes`). Both are optional: a frame without them parses exactly as before.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeSource, type BridgeStart } from "./kind.js";
import { BridgeProtocolError, parseFrame } from "./protocol.js";

const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const VALUE = { breakpoint: "before", node: "check" };
const marked = (extra: object, value: unknown = VALUE) => parseFrame("interrupt", { pause: "breakpoint", value, ...extra });

describe("B1/B2 a marked breakpoint frame with and without ns / nodes", () => {
  it("B1 keeps ns and nodes on the pause", () => {
    expect(marked({ ns: ["review:1"], nodes: ["check"] })).toEqual({
      kind: "interrupt", value: VALUE, pause: { kind: "breakpoint", breakpoint: "before", node: "check", ns: ["review:1"], nodes: ["check"] }
    });
  });

  it("B1 keeps an empty ns (a root pause), a bare checkpointer=True segment and several nodes", () => {
    expect(marked({ ns: [], nodes: ["a", "check"] })).toMatchObject({ pause: { ns: [], nodes: ["a", "check"] } });
    expect(marked({ ns: ["review", "inner:t-2"] })).toMatchObject({ pause: { ns: ["review", "inner:t-2"] } });
    expect(Object.hasOwn((marked({ ns: ["review:1"] }) as { pause: object }).pause, "nodes")).toBe(false);
    expect(Object.hasOwn((marked({ nodes: ["check"] }) as { pause: object }).pause, "ns")).toBe(false);
  });

  it("B2 an old-process frame parses to exactly the earlier object", () => {
    expect(parseFrame("interrupt", { pause: "breakpoint", value: { breakpoint: "after", node: "start" } })).toEqual({
      kind: "interrupt", value: { breakpoint: "after", node: "start" }, pause: { kind: "breakpoint", breakpoint: "after", node: "start" }
    });
    const pause = (marked({}) as { pause: object }).pause;
    expect(Object.keys(pause).sort()).toEqual(["breakpoint", "kind", "node"]);
  });
});

describe("B3 a wrong type for ns / nodes fails closed", () => {
  const cases: [string, object][] = [
    ["ns not an array", { ns: "review:1" }],
    ["ns an object", { ns: { a: 1 } }],
    ["ns null", { ns: null }],
    ["ns entry not a string", { ns: [1] }],
    ["nodes not an array", { nodes: "check" }],
    ["nodes a number", { nodes: 5 }],
    ["non-string name", { nodes: ["check", 3] }]
  ];
  for (const [name, extra] of cases) {
    it(name, () => {
      expect(() => marked(extra)).toThrow(BridgeProtocolError);
    });
  }

  it("256 distinct names including value.node are accepted", () => {
    const nodes = ["check", ...Array.from({ length: 255 }, (_, i) => `n${i}`)];
    expect(marked({ nodes })).toMatchObject({ pause: { nodes } });
  });
});

describe("B3b well-typed ns / nodes that fail a bound or the naming rules are dropped, both, and the pause stays", () => {
  const long = "x".repeat(121);
  const plain = { kind: "interrupt", value: VALUE, pause: { kind: "breakpoint", breakpoint: "before", node: "check" } };
  const cases: [string, object][] = [
    ["61 astral characters (122 UTF-16 units) in a node name", { ns: ["review:1"], nodes: ["check", "\u{1F50E}".repeat(61)] }],
    ["the same name with no ns", { nodes: ["check", "\u{1F50E}".repeat(61)] }],
    ["ns over 2048 UTF-16 units", { ns: Array.from({ length: 40 }, (_, i) => `${"n".repeat(60)}:${i}`) }],
    ["ns over 2048 UTF-16 units by astral characters", { ns: Array.from({ length: 40 }, (_, i) => `${"\u{1F50E}".repeat(30)}:${i}`), nodes: ["check"] }],
    ["a valid nodes list beside a bad ns", { ns: ["a:\u0001b"], nodes: ["check"] }],
    ["a valid ns beside a bad nodes list", { ns: ["review:1"], nodes: ["check", long] }],
    ["empty segment", { ns: [""] }],
    ["segment with a pipe", { ns: ["a:1|b:2"] }],
    ["leading colon", { ns: [":x"] }],
    ["trailing colon", { ns: ["x:"] }],
    ["control character", { ns: ["a:\u0001b"] }],
    ["separator character", { ns: ["a:b\u2028c"] }],
    ["nodes empty", { nodes: [] }],
    ["257 names", { nodes: ["check", ...Array.from({ length: 256 }, (_, i) => `n${i}`)] }],
    ["duplicate names", { nodes: ["check", "check"] }],
    ["empty name", { nodes: ["check", ""] }],
    ["nodes without value.node", { nodes: ["other"] }],
    ["name over 120 characters", { nodes: ["check", long] }]
  ];
  for (const [name, extra] of cases) {
    it(name, () => {
      expect(marked(extra)).toStrictEqual(plain);
    });
  }

  it("exactly 120 UTF-16 units (60 astral characters) are kept", () => {
    const nodes = ["check", "\u{1F50E}".repeat(60)];
    expect(marked({ nodes })).toMatchObject({ pause: { nodes } });
  });
});

describe("B4 ns / nodes on an interrupt frame", () => {
  const one = [{ id: "i-1", value: 1 }];
  const two = [{ id: "a", value: 1 }, { id: "b", value: 2 }];
  for (const extra of [{ ns: [] }, { nodes: ["a"] }, { ns: ["r:1"], nodes: ["a"] }]) {
    it(`throws for ${JSON.stringify(extra)}`, () => {
      expect(() => parseFrame("interrupt", { pause: "interrupt", value: one, ...extra })).toThrow(BridgeProtocolError);
      expect(() => parseFrame("interrupt", { pause: "interrupts", value: two, ...extra })).toThrow(BridgeProtocolError);
    });
  }
});

async function start(entries: readonly object[]): Promise<BridgeStart> {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-pause-path-"));
  roots.push(root);
  const dataRoot = path.join(root, ".omega", "bridge");
  const source: BridgeSource = { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(entries)], cwd: root, env: [] };
  const started = await startBridge({ source, root, dataRoot, timeoutMs: 20_000, output: () => undefined, environment: { PATH: process.env.PATH ?? "/usr/bin" } });
  if (started.ok) stops.push(() => started.process.stop());
  return started;
}

async function runFrame(frame: object) {
  const started = await start([{ id: "graph", state: "native", interrupts: true, pauseMarker: "marked-pause-v1" }]);
  if (!started.ok) throw new Error("the bridge did not start");
  const body = bridgeEntryKind.load(started.values.find((item) => item.entry.id === "graph")!);
  return body.fixture.app.runWorkflow(body.workflow, { interruptFrame: frame } as never, { sessionId: "t" });
}

describe("B5-B7 a scripted run", () => {
  it("B5 records ns and nodes in state.bridge.pause; the waiting value is unchanged", async () => {
    const waiting = await runFrame({ pause: "breakpoint", value: VALUE, ns: ["review:1"], nodes: ["check"] });
    expect(waiting.status).toBe("waiting");
    expect(waiting.output).toEqual({ waiting: { kind: "interrupt", value: VALUE } });
    expect(waiting.checkpoints.at(-1)!.state.bridge).toMatchObject({
      pause: { kind: "breakpoint", breakpoint: "before", node: "check", ns: ["review:1"], nodes: ["check"] }
    });
  });

  it("B6 an old process records exactly the earlier pause", async () => {
    const waiting = await runFrame({ pause: "breakpoint", value: VALUE });
    expect(waiting.output).toEqual({ waiting: { kind: "interrupt", value: VALUE } });
    const bridge = waiting.checkpoints.at(-1)!.state.bridge as { pause: unknown };
    expect(bridge.pause).toStrictEqual({ kind: "breakpoint", breakpoint: "before", node: "check" });
  });

  it("B7 a 121-character value.node without ns / nodes parses as before", async () => {
    const node = "n".repeat(121);
    const value = { breakpoint: "before", node };
    expect(marked({}, value)).toStrictEqual({ kind: "interrupt", value, pause: { kind: "breakpoint", breakpoint: "before", node } });
    const waiting = await runFrame({ pause: "breakpoint", value });
    expect(waiting.status).toBe("waiting");
    expect((waiting.checkpoints.at(-1)!.state.bridge as { pause: unknown }).pause).toStrictEqual({ kind: "breakpoint", breakpoint: "before", node });
  });

  it("B8 a frame whose node names are 122 UTF-16 units still records the pause without ns / nodes", async () => {
    const waiting = await runFrame({ pause: "breakpoint", value: VALUE, ns: ["review:1"], nodes: ["check", "\u{1F50E}".repeat(61)] });
    expect(waiting.status).toBe("waiting");
    expect(waiting.output).toEqual({ waiting: { kind: "interrupt", value: VALUE } });
    expect((waiting.checkpoints.at(-1)!.state.bridge as { pause: unknown }).pause).toStrictEqual({ kind: "breakpoint", breakpoint: "before", node: "check" });
  });
});
