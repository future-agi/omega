// @vitest-environment jsdom
// A viewer (info.caller.may = []) is never offered New project, Rename or Delete of a project, New queue, Add to queue (the Runs row menu
// item and the checkboxes' chooser), Review next run or a conversation's metadata Edit: each is off up front with the one reason
// "Your role can't …" (caller-may.ts), and a 403 met anyway on a queue create says the same words, never "Something went wrong".
// Real components on a connection whose server answers from a fake fetch. Deterministic component interactions; not browser evidence.
import { StudioClientError, type StudioCaller, type StudioInfo, type StudioThread } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddToQueue } from "../annotation-queues/AddToQueue.js";
import { QueueReviewer } from "../annotation-queues/QueueReviewer.js";
import { ReviewSheet } from "../annotation-queues/ReviewSheet.js";
import { queueErrorWords } from "../annotation-queues/queue-words.js";
import { ProjectsScreen } from "../projects/ProjectsScreen.js";
import { RunsSheet } from "../runs/RunsSheet.js";
import { ThreadRow } from "../threads/ThreadRow.js";
import { railThreads } from "../threads/shown-thread.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "help-desk", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["runs", "threads", "presets", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const thread: StudioThread = {
  id: "thread_1", name: "Refund for order A-1001", entryId: "support", metadata: { team: "billing" }, status: "idle", runs: [], runCount: 1,
  lastRunId: "run_1", lastRunStatus: "succeeded", createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z"
};
const run = {
  id: "run_finished_aaaa1111", workflowId: "wf-support", traceId: "trace-1", status: "succeeded", createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:02.000Z", lastCheckpointId: null, threadId: "thread_1", entryId: "support", project: null
};
const project = { protocol: "studio-project/1", id: "proj_1", name: "billing", description: null, createdAt: "2026-11-01T10:00:00.000Z", actor: "ada", runCount: 0, lastRunAt: null };
const queue = { protocol: "studio-annotation-queue/1", id: "q_1", name: "Refunds", description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-01T10:00:00.000Z", actor: "ada", counts: { pending: 1, done: 0 } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/projects") return json({ protocol: "studio-project/1", items: projects, nextCursor: null });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") return json({ protocol: "studio-annotation-queue/1", items: queues, nextCursor: null });
  if (method === "GET" && url.pathname === "/studio/v1/runs") return json({ runs: [run], total: 1, nextOffset: null });
  if (method !== "GET") return json({ error: { code: "forbidden", message: "Viewers can only read." } }, 403);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
}
let projects: unknown[] = [];
let queues: unknown[] = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(server)); projects = []; queues = []; });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const noop = () => undefined;
const viewer: StudioCaller = { name: "Sam Rivera", kind: "user", id: "sam", may: [] };

async function show(caller: StudioCaller, page: ReactElement): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{page}</ConnectionProvider>));
  return host;
}
const find = async (page: HTMLElement, testId: string): Promise<HTMLElement> => {
  await vi.waitFor(() => expect(page.querySelector(`[data-testid="${testId}"]`), testId).not.toBeNull());
  return page.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
};
const click = async (page: HTMLElement, testId: string) => { const control = await find(page, testId); await act(async () => { control.click(); }); };
/** Off (disabled, or aria-disabled for a menu item) with the reason as its title, and the reason said as words a person sees. */
async function offWith(page: HTMLElement, testId: string, reason: string) {
  const control = await find(page, testId);
  const off = (control as HTMLButtonElement).disabled === true || control.getAttribute("aria-disabled") === "true";
  expect({ testId, off, title: control.getAttribute("title") }).toEqual({ testId, off: true, title: reason });
  expect(page.textContent).toContain(reason);
}

describe("a viewer is not offered projects, review queues or metadata edits, and a refusal says the role", () => {
  it("New project, and a project's Rename and Delete, are off with the reason", async () => {
    let page = await show(viewer, <ProjectsScreen navigate={noop} />);
    await offWith(page, "project-new", "Your role can't create projects");
    act(() => root?.unmount()); host?.remove();
    projects = [project];
    page = await show(viewer, <ProjectsScreen navigate={noop} />);
    await offWith(page, "project-new", "Your role can't create projects");
    await offWith(page, "project-rename", "Your role can't rename projects");
    await offWith(page, "project-delete", "Your role can't delete projects");
  });

  it("New queue, a queue's Delete and Review next run are off with the reason", async () => {
    let page = await show(viewer, <ReviewSheet close={noop} />);
    await offWith(page, "queues-new", "Your role can't create review queues");
    act(() => root?.unmount()); host?.remove();
    queues = [queue];
    page = await show(viewer, <ReviewSheet close={noop} />);
    await offWith(page, "queues-new", "Your role can't create review queues");
    await offWith(page, "queue-delete", "Your role can't delete review queues");
    act(() => root?.unmount()); host?.remove();
    page = await show(viewer, <QueueReviewer queue={queue as never} onBack={noop} />);
    await offWith(page, "reviewer-claim", "Your role can't review runs in queues");
  });

  it("Add to queue is off in the chooser and in the Runs row menu", async () => {
    queues = [queue];
    let page = await show(viewer, <AddToQueue runIds={[run.id]} />);
    await offWith(page, "aq-add", "Your role can't add runs to review queues");
    act(() => root?.unmount()); host?.remove();
    page = await show(viewer, <RunsSheet close={noop} />);
    await click(page, "run-actions");
    await offWith(page, "run-add-to-queue", "Your role can't add runs to review queues");
  });

  it("a conversation's metadata Edit is off with the reason", async () => {
    const page = await show(viewer, <ul><ThreadRow shown={railThreads([thread], new Set(), "")[0]!} current={false} currentRunId={undefined} showEntry={false}
      openThread={noop} openRun={noop} rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} /></ul>);
    await click(page, "thread-menu");
    await click(page, "thread-metadata-open");
    await offWith(page, "thread-metadata-edit", "Your role can't rename conversations or edit their metadata");
  });

  it("opening a viewer's metadata panel from the menu keeps focus in it (Edit stays focusable while off), and a refused menu item shows its reason in words", async () => {
    const page = await show(viewer, <ul><ThreadRow shown={railThreads([thread], new Set(), "")[0]!} current={false} currentRunId={undefined} showEntry={false}
      openThread={noop} openRun={noop} rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} /></ul>);
    await click(page, "thread-menu");
    for (const item of page.querySelectorAll<HTMLElement>('[role="menuitem"][aria-disabled="true"]')) {
      expect({ item: item.dataset.testid, words: item.querySelector(".refused-note")?.textContent }).toEqual({ item: item.dataset.testid, words: item.getAttribute("title") });
    }
    await click(page, "thread-metadata-open");
    const edit = await find(page, "thread-metadata-edit");
    await vi.waitFor(() => expect(document.activeElement).toBe(edit));
    expect((edit as HTMLButtonElement).disabled).toBe(false);
  });

  it("a 403 on a queue create, add or review reads \"Your role can't …\", never \"Something went wrong\"", () => {
    const refused = new StudioClientError(403, "forbidden", "Viewers can only read.");
    expect(queueErrorWords(refused, "queues:create", info(viewer))).toBe("Your role can't create review queues");
    expect(queueErrorWords(refused, "queues:add", info(viewer))).toBe("Your role can't add runs to review queues");
    // Where the server named no list (omega dev), the server's refusal with its reason; still never the generic line.
    expect(queueErrorWords(refused, "queues:review", undefined)).toBe("The server refused this: Viewers can only read.");
  });
});
