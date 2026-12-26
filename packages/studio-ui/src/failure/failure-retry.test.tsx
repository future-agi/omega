// Historical failure cards are read-only until the person acts (UX audit run-graph-1).
import { Children, isValidElement, type DependencyList, type Dispatch, type EffectCallback, type ReactElement, type ReactNode, type SetStateAction } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioForkPlan, StudioRunView } from "@omega/studio-protocol/client";
import { FailureCard, type FailureCardProps } from "./FailureCard.js";

const fixture = vi.hoisted(() => {
  const api = { previewFork: vi.fn(), fork: vi.fn(), entry: vi.fn() };
  return {
    api, connection: { call: <T,>(request: (client: typeof api) => T): T => request(api) }, generation: 0,
    host: undefined as CardHost | undefined
  };
});

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: fixture.connection }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: fixture.generation }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../breakpoints/breakpoints-context.js", () => ({ useOptionalBreakpoints: () => undefined }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: <T,>(initial?: T | (() => T)) => fixture.host === undefined ? react.useState(initial) : fixture.host.state(initial),
    useRef: <T,>(initial: T) => fixture.host === undefined ? react.useRef(initial) : fixture.host.ref(initial),
    useEffect: (effect: EffectCallback, deps?: DependencyList) => fixture.host === undefined ? react.useEffect(effect, deps) : fixture.host.effect(effect, deps)
  };
});

// Unit tests run in Node without a DOM renderer. This small lifecycle host mounts the real card's hooks, preserves
// state/refs, runs effects after each render, and cleans up changed effects/unmounts. Unlike SSR alone, it exercises
// the production countdown and fork callback. Descendant markup still uses React's renderToStaticMarkup.
class CardHost {
  private cursor = 0;
  private values: unknown[] = [];
  private effects: Array<{ deps: DependencyList | undefined; cleanup: ReturnType<EffectCallback> }> = [];
  private pending: Array<() => void> = [];
  private dirty = true;
  private mounted = true;
  tree!: ReactElement;

  constructor(public props: FailureCardProps) {}

  state<T>(initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
    const slot = this.cursor++;
    if (!(slot in this.values)) this.values[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
    return [this.values[slot] as T, (update) => {
      if (!this.mounted) return;
      const next = typeof update === "function" ? (update as (value: T) => T)(this.values[slot] as T) : update;
      if (!Object.is(next, this.values[slot])) { this.values[slot] = next; this.dirty = true; }
    }];
  }

  ref<T>(initial: T): { current: T } {
    const slot = this.cursor++;
    if (!(slot in this.values)) this.values[slot] = { current: initial };
    return this.values[slot] as { current: T };
  }

  effect(effect: EffectCallback, deps?: DependencyList): void {
    const slot = this.cursor++;
    const before = this.effects[slot];
    if (before?.deps !== undefined && deps !== undefined && deps.length === before.deps.length
      && deps.every((value, index) => Object.is(value, before.deps![index]))) return;
    this.pending.push(() => {
      if (typeof before?.cleanup === "function") before.cleanup();
      this.effects[slot] = { deps, cleanup: effect() };
    });
  }

  render(): void {
    do {
      this.dirty = false;
      this.cursor = 0;
      fixture.host = this;
      try { this.tree = FailureCard(this.props); } finally { fixture.host = undefined; }
      for (const effect of this.pending.splice(0)) effect();
    } while (this.dirty);
  }

  async settle(): Promise<void> {
    // Drain the preview/fork promise chain, including its finally callback, rendering state changes between jobs.
    for (let job = 0; job < 6; job++) {
      await Promise.resolve();
      if (this.dirty && this.mounted) this.render();
    }
  }

  async seconds(count: number): Promise<void> {
    for (let second = 0; second < count; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await this.settle();
    }
  }

  unmount(): void {
    this.mounted = false;
    for (const effect of this.effects) if (typeof effect?.cleanup === "function") effect.cleanup();
  }
}

type ButtonProps = { "data-testid"?: string; "data-variant"?: string; children?: ReactNode; disabled?: boolean; onClick?: () => void };
function retryButton(node: ReactNode): ReactElement<ButtonProps> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ButtonProps>(child)) continue;
    if (child.type === "button" && child.props["data-testid"] === "retry-step") return child;
    const found = retryButton(child.props.children);
    if (found !== undefined) return found;
  }
  return undefined;
}

const PLAN = {
  kind: "replay", runId: "historical-failure", checkpointId: "before-draft", step: 1, editedNodeIds: [], inheritedNodeIds: ["input"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["draft"], wasFrontier: ["draft"], willRun: ["draft"], nowUnreachable: [],
  inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false },
  notRewound: ["outside services", "model sampling"]
} as unknown as StudioForkPlan;
const VIEW = {
  entryId: "support", status: "failed", steps: [],
  checkpoints: [{ id: "before-draft", phase: "after_superstep", nextNodeIds: ["draft"], completedNodeIds: ["input"] }]
} as unknown as StudioRunView;
const mounted: CardHost[] = [];

async function mount(overrides: Partial<FailureCardProps> = {}): Promise<CardHost> {
  const card = new CardHost({
    runId: "historical-failure", view: VIEW, agent: "Support", title: (id) => id, canRetry: true, primary: false, onRetried: vi.fn(),
    failed: { nodeId: "draft", nodeKind: "agent", error: "429 Too Many Requests: retry after 2s", attempts: 1, declared: 1, step: 1, input: undefined, durationMs: 100 },
    ...overrides
  });
  mounted.push(card);
  card.render();
  await card.settle();
  return card;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { activeElement: null });
  fixture.generation = 0;
  fixture.api.previewFork.mockReset().mockResolvedValue({ plan: PLAN });
  fixture.api.fork.mockReset().mockResolvedValue({ run: { id: "explicit-retry" } });
});
afterEach(() => {
  for (const card of mounted.splice(0)) card.unmount();
  fixture.host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a mounted rate-limit failure requires an explicit retry", () => {
  it.each([false, true])("never forks or navigates when the recorded wait expires (primary=%s)", async (primary) => {
    const card = await mount({ primary });
    expect(fixture.api.previewFork).toHaveBeenCalledWith("historical-failure", { checkpointId: "before-draft" });
    expect(renderToStaticMarkup(card.tree)).toContain("The provider asked to wait 2 s.");
    expect(fixture.api.fork).not.toHaveBeenCalled();

    // No click, key, model setup, or other user action: merely leave the historical card mounted past its wait.
    await card.seconds(3);
    expect(fixture.api.fork).not.toHaveBeenCalled();
    expect(card.props.onRetried).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(card.tree)).toContain("Retry this step");
  });

  it("does not arm a retry when an old version is reopened, remounted, or its plan reloads", async () => {
    for (let visit = 0; visit < 3; visit++) {
      const card = await mount();
      fixture.generation++;
      card.render();
      await card.settle();
      await card.seconds(3);
      expect(fixture.api.fork).not.toHaveBeenCalled();
      expect(card.props.onRetried).not.toHaveBeenCalled();
      card.unmount();
    }
    expect(fixture.api.previewFork).toHaveBeenCalledTimes(6);
  });

  it("leads with Retry after an ordinary failure, and never after a call nobody knows the end of", async () => {
    const failed = { nodeId: "draft", nodeKind: "agent", attempts: 1, declared: 1, step: 1, input: undefined, durationMs: 100 };
    const ordinary = await mount({ primary: true, failed: { ...failed, error: "socket hang up" } });
    expect(retryButton(ordinary.tree)!.props["data-variant"]).toBe("primary");
    const open = await mount({ primary: true, failed: { ...failed,
      error: "Durable tool step tool-1 is started; its external effect is indeterminate, so Omega will not execute it again. The step is a call of place_order, and no saved result says how it ended." } });
    expect(retryButton(open.tree)!.props["data-variant"]).toBe("secondary");
    const card = renderToStaticMarkup(open.tree);
    expect(card).toContain("place_order may have gone through. Check there first.");
    expect(card).toContain("Retry can run place_order a second time");
    expect(fixture.api.fork).not.toHaveBeenCalled();
  });

  it("names the key of another service that the step needs and the place that takes it, and no Retry that is not there", async () => {
    const error = "Adapter execution failed: ValueError: No API key provided. Set the SEARCH_API_KEY environment variable.";
    const failed = { nodeId: "draft", nodeKind: "agent", attempts: 1, declared: 1, step: 1, input: undefined, durationMs: 100, error };
    const words = (card: CardHost) => renderToStaticMarkup(card.tree).replaceAll("&quot;", '"').replaceAll("&#x27;", "'");
    fixture.api.entry.mockResolvedValue({ source: { module: "./langgraph.json", export: "needs" } });
    fixture.api.previewFork.mockRejectedValue(new Error("Studio does not hold a native SDK checkpoint for this checkpoint"));
    const graph = words(await mount({ failed }));
    expect(fixture.api.entry).toHaveBeenCalledTimes(1);
    expect(fixture.api.entry).toHaveBeenCalledWith("support");
    expect(graph).toContain('data-cause="variable"');
    expect(graph).toContain("This step needs SEARCH_API_KEY and does not have it.");
    expect(graph).toContain(error);
    expect(graph).toContain('add "SEARCH_API_KEY": "" to "env" in langgraph.json');
    expect(graph).toContain("Then send it again.");
    expect(graph).not.toMatch(/press Retry|The model could not be reached|model's key/);

    // A step that can be retried says so, and an entry that cannot be read still gets the shell's words.
    fixture.api.entry.mockRejectedValue(new Error("gone"));
    fixture.api.previewFork.mockResolvedValue({ plan: PLAN });
    const own = words(await mount({ failed }));
    expect(own).toContain("Set SEARCH_API_KEY in the shell where you start omega dev and start it again. Then press Retry this step: the steps before it are reused.");

    // The model's own key keeps its words, also where no Retry is on offer.
    fixture.api.previewFork.mockRejectedValue(new Error("Studio does not hold a native SDK checkpoint for this checkpoint"));
    const missing = { ...failed, error: "Agent execution failed: Error: No API key provided. Set the OPENAI_API_KEY environment variable." };
    for (const source of [{ source: { module: "./langgraph.json" }, runtime: { language: "python" } }, { source: { module: "omega:node-discovery" }, runtime: { language: "node" } }]) {
      fixture.api.entry.mockResolvedValue(source);
      const model = words(await mount({ failed: missing }));
      expect(model).toContain("The model could not be reached with the credentials this machine has.");
      expect(model).toContain("Set the model's key for omega dev, then send it again.");
    }
    // A JavaScript graph gets it only when langgraph.json names it.
    fixture.api.entry.mockResolvedValue({ source: { module: "./langgraph.json" }, runtime: { language: "node" } });
    const script = words(await mount({ failed: missing }));
    expect(script).toContain("The model could not be reached with the credentials this machine has.");
    expect(script).toContain('Set OPENAI_API_KEY in the shell where you start omega dev, add "OPENAI_API_KEY": "" to "env" in langgraph.json');
    // Nothing else reads the entry.
    fixture.api.entry.mockClear();
    await mount({ failed: { ...failed, error: "Request failed with status 401 Unauthorized" } });
    expect(fixture.api.entry).not.toHaveBeenCalled();
  });

  it("cannot retry by itself after retry eligibility is revoked", async () => {
    const card = await mount();
    card.props = { ...card.props, canRetry: false };
    card.render();
    expect(retryButton(card.tree)).toBeUndefined();
    await card.seconds(3);
    expect(fixture.api.fork).not.toHaveBeenCalled();
    expect(card.props.onRetried).not.toHaveBeenCalled();
  });

  it("still forks exactly once when the person presses Retry this step", async () => {
    const card = await mount();
    const button = retryButton(card.tree);
    expect(button).toBeDefined();
    expect(button!.props.disabled).toBe(false);
    button!.props.onClick!();
    await card.settle();
    await card.seconds(3);
    expect(fixture.api.fork).toHaveBeenCalledTimes(1);
    expect(fixture.api.fork).toHaveBeenCalledWith("historical-failure", {
      checkpointId: "before-draft", reason: "Retry this step"
    }, { background: true });
    expect(card.props.onRetried).toHaveBeenCalledTimes(1);
    expect(card.props.onRetried).toHaveBeenCalledWith("explicit-retry");
  });
});
