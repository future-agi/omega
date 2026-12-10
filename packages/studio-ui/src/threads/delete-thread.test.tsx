// Deleting a thread says only what will be true (W7 verify-c5.1 findings 1 and 2). While a run of the thread executes,
// the server refuses: the dialog says so in place and offers no Delete, and the page stays on the thread (the screen
// shows the thread until the server agrees; only a thread the page itself is deleting, once deleted, shows its entry).
// A workflow module that brings its own run store keeps the runs: the dialog and the deleted screen say so, and "with
// its runs" is said only when the runs went too.
// An Omega Agents thread (OWNER-09): Studio's delete never erases the harness's own files, so the dialog says the
// transcript and any memory notes stay on disk and names the explicit purge for each; a memory scope is shared, so its
// purge is said to reach every conversation that uses it. Said only for an omega-agent entry's thread that has runs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STUDIO_CHANGE_DELTA, studioChangeSnapshot, type StudioChangeRun, type StudioThread } from "@omega/studio-protocol/client";
import { EMPTY_PROJECT_STORE, withFrame } from "../changes/project-store.js";
import { screenOf, THREAD_DELETED, THREAD_DELETED_RUNS_KEPT, type DeletedThreads } from "../router/useScreen.js";
import {
  DeleteThread, deleteThreadRequest, deleteThreadRunsLine, deletingNow, HARNESS_ERASE_LABEL, HARNESS_ERASED, harnessSessionOf, THREAD_BUSY
} from "./DeleteThread.js";

const AT = "2026-10-15T10:00:00.000Z";
const thread = (id: string, runIds: readonly string[], status: StudioChangeRun["status"] = "succeeded"): StudioThread => ({
  id, entryId: "support-tools", name: `Thread ${id}`, metadata: {}, status: status === "running" ? "busy" : "idle",
  runs: runIds.map((runId) => ({ id: runId, status, toolCallWaiting: false })), runCount: runIds.length,
  lastRunId: runIds.at(-1) ?? null, lastRunStatus: runIds.length === 0 ? null : status, createdAt: AT, updatedAt: AT
});
const run = (id: string, threadId: string | null): StudioChangeRun => ({
  id, threadId, entryId: "support-tools", status: "succeeded", toolCallWaiting: false, attempt: 1, lastCheckpointId: "c1", updatedAt: AT
});
const change = (seq: number, body: { removedRunIds?: string[]; removedThreadIds?: string[]; runs?: StudioChangeRun[] }) => ({
  kind: STUDIO_CHANGE_DELTA, epoch: "e", seq, runs: [], removedRunIds: [], threads: [], removedThreadIds: [], interrupts: [], removedInterruptIds: [],
  ...body
} as const);
const route = { kind: "thread", threadId: "thread_1", runId: "run_1", xray: 0 } as const;
const read = { id: "thread_1", thread: thread("thread_1", ["run_1"]) };
// As renderToStaticMarkup writes text.
const markup = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const none: DeletedThreads = { removed: new Set(), kept: new Map(), leaving: new Set() };
const dialog = (props: Partial<Parameters<typeof DeleteThread>[0]>) => renderToStaticMarkup(
  <DeleteThread thread={thread("thread_1", ["run_1"])} problem={undefined} executing={false} keepsRuns={false} harnessSession={false}
    confirm={() => undefined} keep={() => undefined} {...props} />
);

describe("deleting a thread says only what will be true", () => {
  it("a thread whose run executes: the dialog says why and offers no Delete; the server's refusal says the same", () => {
    const busy = dialog({ executing: true });
    expect(busy).toContain(THREAD_BUSY);
    expect(busy).not.toContain('data-testid="confirm-delete"');
    expect(busy).toContain('data-testid="keep-thread"');
    // Refused by the server after all (its run started a moment ago): the same words, never "Something went wrong".
    const refused = dialog({ problem: THREAD_BUSY });
    expect(refused).toContain(THREAD_BUSY);
    expect(refused).not.toContain("Something went wrong");
    expect(dialog({ problem: "disk full" })).toContain("Something went wrong: disk full");
    expect(dialog({})).toContain('data-testid="confirm-delete"');
  });

  it("the page stays on the thread until the server agrees: a thread it is deleting shows the thread until a change says it was deleted", () => {
    const leaving: DeletedThreads = { ...none, leaving: new Set(["thread_1"]) };
    expect(screenOf(route, read, leaving)).toMatchObject({ kind: "graph", route: { kind: "thread", threadId: "thread_1" } });
    // Deleted (the server agreed): its entry, where the page goes next, never a "deleted" screen.
    const gone = screenOf(route, read, { ...leaving, removed: new Set(["thread_1"]) });
    expect(gone).toMatchObject({ kind: "graph", entryId: "support-tools", route: { kind: "entry", entryId: "support-tools", runId: undefined } });
    // Deleted elsewhere (not by this page): it says so.
    expect(screenOf(route, read, { ...none, removed: new Set(["thread_1"]) })).toMatchObject({ kind: "missing", deleted: true, message: THREAD_DELETED });
  });

  it("runs kept by the workflow's own store: the store remembers them, and neither the screen nor the dialog says they were deleted", () => {
    let store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot({
      runs: { run_1: run("run_1", "thread_1"), run_2: run("run_2", "thread_2") },
      threads: { thread_1: thread("thread_1", ["run_1"]), thread_2: thread("thread_2", ["run_2"]) }, interrupts: {}
    }, "e", 0));
    // thread_1 deleted with a module store: its run stays listed (unlinked). thread_2 deleted with Studio's store: its run goes.
    store = withFrame(store, change(1, { removedThreadIds: ["thread_1"], runs: [run("run_1", null)] }));
    store = withFrame(store, change(2, { removedThreadIds: ["thread_2"], removedRunIds: ["run_2"] }));
    expect([store.keptRuns.get("thread_1"), store.keptRuns.get("thread_2")]).toEqual([["run_1"], []]);
    const deleted: DeletedThreads = { removed: store.removedThreads, kept: store.keptRuns, leaving: new Set() };
    expect(screenOf(route, read, deleted)).toMatchObject({ kind: "missing", message: THREAD_DELETED_RUNS_KEPT });
    expect(screenOf({ ...route, threadId: "thread_2" }, undefined, deleted)).toMatchObject({ kind: "missing", message: THREAD_DELETED });
    expect(THREAD_DELETED_RUNS_KEPT).not.toContain("with its runs");
    expect(dialog({ keepsRuns: true })).toContain("Its run stays in the workflow&#x27;s own run store, which Studio does not delete from.");
    expect(deleteThreadRunsLine(1, true)).toBe("Its run stays in the workflow's own run store, which Studio does not delete from.");
    expect(deleteThreadRunsLine(2, false)).toBe("Its 2 runs are deleted with it.");
    expect(deleteThreadRunsLine(0, true)).toBe("It has no runs.");
  });

  it("an Omega Agents thread: the transcript is erased by default, memory notes stay on disk, and the dialog names the explicit purge for memory", () => {
    const shown = dialog({ harnessSession: true });
    expect(shown).toContain('data-testid="delete-thread-harness"');
    expect(shown).toContain('aria-describedby="delete-thread-text delete-thread-harness"');
    // The words gate BW2 approved changed with the erase (they were pinned byte for byte before): now the erase is the default.
    expect(shown).toContain(markup("Deleting it stops this conversation from continuing in Studio and erases the agent's saved transcript under .omega/agents/sessions."
      + " Notes the agent saved to memory under .omega/agents/memory stay; other conversations may share that memory scope."
      + " To erase a whole memory scope, for every conversation that uses it, run"));
    expect(shown).toContain(`<code>${markup("omega agents purge --workspace <absolute-dir> --memory <scope>")}</code>.`);
    expect(shown).not.toContain("--session");
    // The paragraph as a user reads it (gate BW2 OWNER09-RENDERED).
    const paragraph = /<p id="delete-thread-harness"[^>]*>([\s\S]*?)<\/p>/.exec(shown)?.[1] ?? "";
    const text = paragraph.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    expect(createHash("sha256").update(text, "utf8").digest("hex")).toBe("71824667b951bcd5240b4fbf00c98362c91a7cbef799515929c72db1e12f53fb");
    // Studio's own record still goes as before.
    expect(shown).toContain("Its run is deleted with it.");
    expect(shown).toContain("This can&#x27;t be undone.");
  });

  it("an Omega Agents thread offers to erase its saved transcript, checked by default, and Delete carries the choice", () => {
    const shown = dialog({ harnessSession: true });
    expect(shown).toContain('data-testid="delete-thread-erase"');
    expect(shown).toContain('checked=""');
    expect(shown).toContain(markup("Also erase the agent's saved transcript"));
    expect(shown).toContain(markup("Deleting it stops this conversation from continuing in Studio and erases the agent's saved transcript under .omega/agents/sessions."));
    expect(shown).not.toContain("--session");
    expect(HARNESS_ERASE_LABEL).toBe("Also erase the agent's saved transcript");
    expect(HARNESS_ERASED).toContain("erases the agent's saved transcript");
    for (const props of [{ harnessSession: false }, { harnessSession: true, thread: thread("thread_0", []) }, { harnessSession: true, executing: true }]) {
      expect(dialog(props)).not.toContain("delete-thread-erase");
    }
    expect(deleteThreadRequest(true, true)).toEqual({ eraseTranscript: true });
    expect(deleteThreadRequest(true, false)).toEqual({});
    expect(deleteThreadRequest(false, true)).toEqual({});
  });

  it("says nothing of a harness for any other entry's thread, or for an Omega Agents thread that never ran", () => {
    for (const props of [{ harnessSession: false }, { harnessSession: true, thread: thread("thread_0", []) }]) {
      const shown = dialog(props);
      expect(shown).not.toContain('data-testid="delete-thread-harness"');
      expect(shown).not.toContain("omega agents purge");
      expect(shown).toContain('aria-describedby="delete-thread-text"');
    }
  });

  it("the rail says it only for a thread whose entry is known to be an omega-agent entry", () => {
    const entries = { state: "ready", value: [{ id: "support-tools", kind: "omega-agent" }, { id: "triage", kind: "agent" }] } as const;
    expect(harnessSessionOf(entries, "support-tools")).toBe(true);
    expect(harnessSessionOf(entries, "triage")).toBe(false);
    expect(harnessSessionOf(entries, "gone")).toBe(false);
    expect(harnessSessionOf(entries, null)).toBe(false);
    expect(harnessSessionOf({ state: "loading" }, "support-tools")).toBe(false);
    expect(harnessSessionOf({ state: "failed", message: "offline" }, "support-tools")).toBe(false);
  });

  it("the dialog follows the thread as the change stream tells it now: a first run that ends while it is open brings the disclosure", () => {
    const opened = thread("thread_0", []);
    expect(deletingNow({}, opened)).toBe(opened);
    const ran = thread("thread_0", ["run_9"]);
    expect(deletingNow({ thread_0: ran }, opened)).toBe(ran);
    expect(dialog({ harnessSession: true, thread: deletingNow({}, opened) })).not.toContain('data-testid="delete-thread-harness"');
    expect(dialog({ harnessSession: true, thread: deletingNow({ thread_0: ran }, opened) })).toContain('data-testid="delete-thread-harness"');
  });

  it("the adapter README says when the dialog shows the disclosure, in the gate-approved words (BW2 OWNER09-U5)", () => {
    const readme = readFileSync(new URL("../../../studio-adapter-omega-agents/README.md", import.meta.url), "utf8");
    const start = readme.indexOf("  For a thread with at least one run whose entry Studio lists as an");
    const end = readme.indexOf("it does not disable future memory writes.", start) + "it does not disable future memory writes.".length;
    expect(start).toBeGreaterThan(0);
    expect(createHash("sha256").update(readme.slice(start, end), "utf8").digest("hex")).toBe("eebd34f1b353a9a1c61338bc83db548cf488f47cd8b11cb08c3173ddcfb39b78");
  });
});
