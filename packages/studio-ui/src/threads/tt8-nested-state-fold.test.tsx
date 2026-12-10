// Nested graph state folds (scripted connection; the child runs and subgraph payloads are fixtures, not a live run).
// Each nested graph and each state key that holds more fields is a real button with aria-expanded: the first two levels
// start open, deeper ones start folded with a short count of what they hold, and each one opens and folds on its own.
import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioThreadState, StudioThreadSubgraphState } from "@omega/studio-protocol/client";
import { SubgraphState } from "./SubgraphState.js";
import type { RecordedChild } from "./recorded-children.js";
import { ActionHost, controls, type ControlProps } from "../presets/actions.test-helpers.js";

const h = vi.hoisted(() => {
  const h = { state: undefined as unknown, connection: { call: async (work: (api: unknown) => Promise<unknown>) => work({ threadState: async () => h.state }) } };
  return h;
});
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: h.connection, epoch: 1 })
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, () => undefined] }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: () => null }));

const LONG = "The quick brown fox jumps over the lazy dog and keeps running across the long field to the far gate. ".repeat(5).trim();
const values = { topic: "refunds", nodes: { echo_env: { output: { name: LONG, count: 2 } } } };
const recorded = (node: string, children: RecordedChild[] = []): RecordedChild => ({
  node, runId: `run-${node}`, namespace: node, status: "succeeded", superstep: 0,
  steps: [{ nodeId: "input", word: "Done" }, { nodeId: "echo_env", word: "Done" }], values, output: undefined, children
});
const tree = recorded("research", [recorded("deep", [recorded("deeper", [recorded("deepest")])])]);

const stopped = (node: string, namespace: string, subgraphs: StudioThreadSubgraphState[] = []): StudioThreadSubgraphState => ({
  node, namespace, cut: false, subgraphs,
  state: { runId: "run", threadId: "thread", status: "waiting", checkpointId: "c", phase: "after_superstep", superstep: null, values: { a: 1, b: 2 }, next: ["x"], completed: [], output: null }
});

let host: ActionHost | undefined;
async function mount(children: readonly RecordedChild[]) {
  host = new ActionHost(() => <SubgraphState threadId="thread" checkpointId="checkpoint" edit={undefined} recorded={children} />);
  await host.settle();
  return host;
}
type Fold = ReactElement<ControlProps & { type?: string; "aria-expanded"?: boolean; "data-name"?: string }>;
const folds = (): Fold[] => controls(host!.tree, "nested-fold") as Fold[];
const fold = (name: string, index = 0): Fold => {
  const found = folds().filter((item) => item.props["data-name"] === name)[index];
  if (found === undefined) throw new Error(`No fold for ${name}`);
  return found;
};
const toggle = (name: string, index = 0) => { fold(name, index).props.onClick!(); host!.render(); };
const html = () => renderToStaticMarkup(<>{host!.tree}</>);

beforeEach(() => { h.state = { threadId: "thread", runId: "run", state: null, subgraphs: [] } satisfies Partial<StudioThreadState>; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("Nested graph state folds", () => {
  it("names each nested graph with a real button: the first two levels open, the third folded with a count, the fourth not drawn", async () => {
    await mount([tree]);
    for (const name of ["Research", "Deep", "Deeper"]) {
      expect(fold(name).type).toBe("button");
      expect(fold(name).props.type).toBe("button");
    }
    expect(fold("Research").props["aria-expanded"]).toBe(true);
    expect(fold("Deep").props["aria-expanded"]).toBe(true);
    expect(fold("Deeper").props["aria-expanded"]).toBe(false);
    expect(folds().some((item) => item.props["data-name"] === "Deepest")).toBe(false);
    expect(html()).toContain("2 steps · 2 state keys · 1 nested graph");
  });

  it("starts state keys past the second level folded, with how many keys they hold", async () => {
    await mount([recorded("research")]);
    expect(fold("nodes").props["aria-expanded"]).toBe(true);
    expect(fold("echo_env").props["aria-expanded"]).toBe(true);
    expect(fold("output").props["aria-expanded"]).toBe(false);
    expect(html()).toContain("2 keys");
    expect(html()).not.toContain("The quick brown fox");
  });

  it("opens and folds each node on its own", async () => {
    await mount([tree]);
    toggle("Deeper");
    expect(fold("Deeper").props["aria-expanded"]).toBe(true);
    expect(fold("Deepest").props["aria-expanded"]).toBe(false);
    expect(fold("Deep").props["aria-expanded"]).toBe(true);
    const outputs = folds().filter((item) => item.props["data-name"] === "output").length;
    toggle("output");
    expect(fold("output").props["aria-expanded"]).toBe(true);
    expect(fold("output", 1).props["aria-expanded"]).toBe(false);
    expect(folds().filter((item) => item.props["data-name"] === "output")).toHaveLength(outputs);
    // The long text reads as one wrapping value, not split into pieces.
    expect(html()).toContain(LONG.slice(0, 120));
    toggle("Research");
    expect(fold("Research").props["aria-expanded"]).toBe(false);
    expect(folds().map((item) => item.props["data-name"])).toEqual(["Research"]);
  });

  it("folds the graphs the run stopped in the same way", async () => {
    h.state = { threadId: "thread", runId: "run", state: null, subgraphs: [
      stopped("sub", "sub:1", [stopped("mid", "sub:1|mid:2", [stopped("low", "sub:1|mid:2|low:3")])])] };
    await mount([]);
    expect(fold("sub").props["aria-expanded"]).toBe(true);
    expect(fold("mid").props["aria-expanded"]).toBe(true);
    expect(fold("low").props["aria-expanded"]).toBe(false);
    expect(html()).toContain("2 state keys");
    toggle("low");
    expect(fold("low").props["aria-expanded"]).toBe(true);
  });

  it("keeps nesting narrow, and narrower on a phone, so text wraps at words across the line", () => {
    const css = readFileSync(new URL("./subgraph-state.css", import.meta.url), "utf8");
    const indent = (rule: RegExp) => Number(rule.exec(css)?.[1]);
    expect(indent(/\.subgraph-list \{[^}]*padding: 0 0 0 (\d+)px/)).toBeLessThanOrEqual(12);
    expect(indent(/@media \(max-width: 480px\) \{[^@]*\.subgraph-list \{[^}]*padding-left: (\d+)px/)).toBeLessThanOrEqual(6);
    expect(css).toMatch(/\.nested-state-sheet \.history-value-fields \{[^}]*padding-left/);
    expect(css).toMatch(/\.subgraph-fold \{[^}]*min-height/);
  });
});
