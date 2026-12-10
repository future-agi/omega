// @vitest-environment jsdom
// One refusal style everywhere: the conversation menu's Delete…, Runs › Run actions' Delete run and Make default each show a refused
// action the same way: the item is aria-disabled with the shared menu-refused class (greyed, no hover highlight, not-allowed
// cursor, theme/studio.css), and its reason is its own visible element with the shared refused-note class under the label, not
// words run into the label and not only a hover title, which no phone shows.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioThread } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON } from "./caller-may.js";
import { ThreadRow } from "../threads/ThreadRow.js";
import { railThread } from "../threads/shown-thread.js";
import { RunsScreen } from "../runs/RunsSheet.js";
import { useMakeDefault } from "../presets/useMakeDefault.js";
import type { usePresets } from "../presets/usePresets.js";

const DEFAULT_REFUSED = "Your role can't change the default assistant";
const run = (id: string): StudioRunListItem => ({
  id, workflowId: "wf-support", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: `thread-${id}`, entryId: "support-agent", project: null
});
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs") return new Response(JSON.stringify({ runs: [run("run_a")], total: 1, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
// The caller's list allows reading and running only: deleting conversations and runs is refused.
const info = { store: { deletesRuns: true }, caller: { may: ["run", "threads:update", "threads:create"] } };
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return info; } };
vi.mock("./ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const thread: StudioThread = {
  id: "thread_1", entryId: "support", name: "Support conversation", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
};
const presets = {
  catalog: { presets: [{ id: "p1", name: "Terse" }], defaultPresetId: null }, chosen: { id: "p1", name: "Terse" },
  refused: { default: DEFAULT_REFUSED }, write: () => Promise.resolve()
} as unknown as ReturnType<typeof usePresets>;
function MakeDefaultHost(): ReactElement { return useMakeDefault("support", "Support", presets).button; }

let root: Root | undefined;
let host: HTMLElement | undefined;
const mount = async (element: ReactElement) => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};
const press = async (selector: string) => { await act(async () => { host!.querySelector<HTMLElement>(selector)!.click(); }); };
beforeEach(() => { info.caller.may = ["run", "threads:update", "threads:create"]; });
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

/** The refused item's shape: aria-disabled, the shared item class, the label alone, and the reason as its own shared-class element. */
function expectRefusedItem(item: HTMLElement | null, label: string, reason: string) {
  expect(item, `${label} is shown`).not.toBeNull();
  expect(item!.getAttribute("aria-disabled")).toBe("true");
  expect(item!.classList.contains("menu-refused"), `${label} carries the shared refused class`).toBe(true);
  const note = item!.querySelector<HTMLElement>(".refused-note");
  expect(note, `${label}'s reason is its own element with the shared class`).not.toBeNull();
  expect(note!.textContent).toBe(reason);
  expect(item!.textContent).toBe(`${label}${reason}`);
}

describe("one refusal style in the conversation menu, Run actions and Make default", () => {
  it("draws each refused item aria-disabled with the shared class and its reason as a separate visible refused-note", async () => {
    await mount(<ThreadRow shown={railThread(thread, new Set<string>())} current={false} currentRunId={undefined} showEntry={false}
      openThread={() => undefined} openRun={() => undefined} rename={() => undefined} askDelete={() => undefined} copy={() => undefined}
      saveMetadata={() => Promise.resolve()} />);
    await press('[data-testid="thread-menu"]');
    expectRefusedItem(host!.querySelector('[data-testid="thread-delete"]'), "Delete…", CALLER_REFUSED_REASON["threads:delete"]);
    await act(async () => { root!.unmount(); }); host!.remove(); root = undefined;

    await mount(<RunsScreen navigate={() => undefined} />);
    await press('[data-testid="run-actions"]');
    expectRefusedItem(host!.querySelector('[data-testid="run-delete"]'), "Delete run", CALLER_REFUSED_REASON["runs:delete"]);
    await act(async () => { root!.unmount(); }); host!.remove(); root = undefined;

    await mount(<MakeDefaultHost />);
    expectRefusedItem(host!.querySelector('[data-testid="preset-make-default"]'), "Make default", DEFAULT_REFUSED);
  });
});
