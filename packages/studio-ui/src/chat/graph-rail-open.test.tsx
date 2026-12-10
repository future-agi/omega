// Chat opens the conversations rail on a wide window; its Graph, the same thread, keeps it open (the rail is not dropped
// on the way from Chat to Graph), and an ordinary entry's view keeps its own closed default.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EntryViewProps } from "../app/EntryView.js";

const seen = vi.hoisted(() => ({ entryViews: [] as Record<string, unknown>[], kind: "agent" }));
vi.mock("../app/EntryView.js", () => ({ EntryView: (props: Record<string, unknown>) => { seen.entryViews.push(props); return null; } }));
vi.mock("./ChatView.js", () => ({ ChatView: () => null }));
vi.mock("../app/hooks.js", () => ({
  useLoad: (key: string) => key.startsWith("chat-entry:")
    ? { state: "ready", value: { id: "support", kind: seen.kind, label: "Support", runnable: true } }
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

const props = (view: "graph" | undefined): EntryViewProps => ({
  route: { kind: "entry", entryId: "support", runId: "run_1", xray: 0, ...(view === undefined ? {} : { view }) },
  entryId: "support", navigate: () => undefined, theme: "light", onThreadChange: () => undefined
} as EntryViewProps);

describe("the conversations rail in an agent's Graph", () => {
  it("opens on a wide window as Chat's does, and an ordinary entry keeps its closed default", () => {
    seen.entryViews = [];
    seen.kind = "agent";
    renderToStaticMarkup(<ChatScreen {...props("graph")} />);
    expect(seen.entryViews.at(-1)?.railOpenWhenWide).toBe(true);
    seen.entryViews = [];
    seen.kind = "graph";
    renderToStaticMarkup(<ChatScreen {...props("graph")} />);
    expect(seen.entryViews.at(-1)?.railOpenWhenWide).toBeUndefined();
  });
});
