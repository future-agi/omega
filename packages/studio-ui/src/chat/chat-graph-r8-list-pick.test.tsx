// @vitest-environment jsdom
// A pick in the conversations list while the agent shows its Graph keeps the Graph (view=graph stays in the route), and
// the Graph's Story / Map choice is kept across Chat <-> Graph: Map, then Chat, then Graph comes back on Map.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EntryViewProps } from "../app/EntryView.js";
import type { StudioPageRoute } from "../router/routes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seen = vi.hoisted(() => ({ entryViews: [] as Record<string, unknown>[] }));
vi.mock("../app/EntryView.js", () => ({ EntryView: (props: Record<string, unknown>) => { seen.entryViews.push(props); return null; } }));
vi.mock("./ChatView.js", () => ({ ChatView: () => null }));
vi.mock("../app/hooks.js", () => ({
  useLoad: (key: string) => key.startsWith("chat-entry:")
    ? { state: "ready", value: { id: "support", kind: "agent", label: "Support", runnable: true } }
    : { state: "loading" }
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: {}, epoch: 0 }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { runs: {} } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../story/agent-name.js", () => ({ keptEntryLabel: () => "Support" }));
vi.mock("../story/useStepCalls.js", () => ({ useStepCalls: () => undefined }));
vi.mock("../story/run-defaults.js", () => ({ runDefaults: () => undefined }));
vi.mock("../failure/load-problem.js", () => ({ entryLoadProblem: () => undefined }));

const { ChatScreen } = await import("./ChatScreen.js");

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

const route = (view: "graph" | undefined, runId = "run_2") =>
  ({ kind: "thread", threadId: "th_1", runId, xray: 0, ...(view === undefined ? {} : { view }) }) as EntryViewProps["route"];

describe("a list pick in an agent's Graph", () => {
  it("keeps the Graph and its Map tab when Turn 1 is picked in the list", () => {
    seen.entryViews = [];
    const moves: StudioPageRoute[] = [];
    const navigate = (next: StudioPageRoute) => { moves.push(next); };
    const props = { entryId: "support", navigate, theme: "light", onThreadChange: () => undefined } as unknown as EntryViewProps;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<ChatScreen {...props} route={route("graph")} />));
    const graph = seen.entryViews.at(-1)!;
    // The rail's row pick: the thread and the run picked, nothing about the view.
    act(() => (graph.navigate as EntryViewProps["navigate"])({ kind: "thread", threadId: "th_1", runId: "run_1", xray: 0 }));
    const picked = moves.at(-1);
    expect(picked !== undefined && picked.kind === "thread" && picked.runId === "run_1" && picked.view === "graph",
      `the pick stays in Graph with Turn 1 selected, got ${JSON.stringify(picked)}`).toBe(true);
  });

  it("comes back on Map after Map -> Chat -> Graph", () => {
    seen.entryViews = [];
    const props = { entryId: "support", navigate: () => undefined, theme: "light", onThreadChange: () => undefined } as unknown as EntryViewProps;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<ChatScreen {...props} route={route("graph")} />));
    // The person picks Map in the Graph.
    const held = seen.entryViews.at(-1)!.map as readonly [boolean, (open: boolean) => void] | undefined;
    act(() => held?.[1](true));
    act(() => root!.render(<ChatScreen {...props} route={route(undefined)} />));
    seen.entryViews = [];
    act(() => root!.render(<ChatScreen {...props} route={route("graph")} />));
    const back = seen.entryViews[0]?.map as readonly [boolean, unknown] | undefined;
    expect(back?.[0] === true, "the Graph opens on Map again").toBe(true);
  });
});
