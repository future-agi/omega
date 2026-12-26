// @vitest-environment jsdom
// Studio's Runs page under omega serve lists the project's saved omega chat sessions: it reads the run list with
// include=chat, and each session is a read-only row with the turns omega runs list prints and the command that reopens
// it. Per-run reads (totals, titles) are for the runs Studio holds, not for a session.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { ChatSessionRow } from "./chat-session-rows.js";
import { RunsScreen } from "./RunsSheet.js";

const run: StudioRunListItem = {
  id: "run_a", workflowId: "wf-support", traceId: "trace-run_a", status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: "thread-run_a", entryId: "support-agent", project: null
};
const SESSION = "chat-1f965529-3efc-4e3d-b5f3-556b58faddde";
const chat = {
  id: SESSION, workflowId: "omega-chat", traceId: "", status: "succeeded", createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:05.000Z",
  lastCheckpointId: null, threadId: null, entryId: null, project: null,
  chatSession: { kind: "chat", source: "cli", turns: 1, command: `omega chat --session ${SESSION}` }
};
const reads: string[] = [];
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  reads.push(`${url.pathname}${url.search}`);
  if (url.pathname === "/studio/v1/runs") return new Response(JSON.stringify({ runs: [chat, run], total: 2, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const info = { store: { deletesRuns: true }, caller: { may: ["queues:add", "runs:delete"] }, capabilities: ["run-totals"] };
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return info; } };
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let root: Root | undefined;
let host: HTMLElement | undefined;
const mount = async (element: ReactElement) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; reads.length = 0;
});

describe("the Runs page lists the saved omega chat sessions", () => {
  it("asks for them, and shows each as a read-only row with its turns and the command that reopens it", async () => {
    await mount(<RunsScreen navigate={() => undefined} />);
    const list = reads.find((read) => read.startsWith("/studio/v1/runs?"));
    expect(new URLSearchParams(list!.split("?")[1]).get("include")).toBe("chat");
    const rows = [...host!.querySelectorAll('[data-testid="runs-chat-row"]')];
    expect(rows.map((row) => row.getAttribute("data-run-id"))).toEqual([SESSION]);
    const words = rows[0]!.textContent ?? "";
    expect(words).toContain("omega chat session");
    expect(words).toContain("Chat from the CLI");
    expect(words).toContain("1 turn");
    expect(words).toContain(`omega chat --session ${SESSION}`);
    expect(words).not.toContain("its name:");
    // Read-only: nothing to open, pick, or act on.
    expect(rows[0]!.querySelector("button, input")).toBeNull();
    // The run Studio holds keeps its own row; no per-run read names the session.
    expect(host!.querySelectorAll('[data-testid="runs-row"]')).toHaveLength(1);
    expect(reads.filter((read) => read.includes(encodeURIComponent(SESSION)) || read.includes(SESSION))).toEqual([]);
    expect(host!.querySelector('[data-testid="runs-empty"]')).toBeNull();
    // The total counts the session, so no run gets a number from it.
    expect(host!.querySelector('[data-testid="runs-row-label"]')).toBeNull();
  });

  it("says which chat a row is when the command cannot name it", async () => {
    const run = { id: "it's $mine", createdAt: "2026-12-01T10:00:00.000Z", chatSession: { kind: "chat", source: "cli", turns: 1, command: "omega chat --session SESSION" } };
    await mount(<ChatSessionRow run={run as never} />);
    expect(host!.querySelector('[data-testid="runs-chat-open"]')!.textContent).toBe(
      "Open it in a terminal: omega chat --session SESSION · its name: it's $mine",
    );
  });
});
