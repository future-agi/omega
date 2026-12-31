// Human feedback on a run: deterministic component interactions with the client mocked; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import type { StudioRunFeedback, StudioRunFeedbackList } from "@omega/studio-protocol";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { RunFeedback } from "./RunFeedback.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const gate = vi.hoisted(() => ({ ready: true, epoch: 0 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: gate.epoch, gate: { kind: gate.ready ? "ready" : "unreachable" } }) }));
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const item = (id: string, fields: Partial<StudioRunFeedback> = {}, runId = "A"): StudioRunFeedback => ({
  protocol: "studio-run-feedback/1", id, runId, key: "thumbs", value: true, score: 1, comment: null, correction: null, source: "studio", actor: "local", createdAt: "2026-11-19T00:00:00Z", ...fields
});
const list = (...feedback: StudioRunFeedback[]): StudioRunFeedbackList => ({ protocol: "studio-run-feedback/1", feedback, nextCursor: null });
let host: ActionHost | undefined;
let target = "A";
async function mount() {
  host = new ActionHost(() => <RunFeedback runId={target} />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const rows = () => controls(host!.tree, "run-feedback-item").map((row) => renderToStaticMarkup(row));
beforeEach(() => {
  target = "A"; gate.ready = true; gate.epoch = 0;
  vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(
    item("feedback_2", { comment: "Clear and short", createdAt: "2026-11-19T00:00:02Z", mine: true }),
    item("feedback_1", { key: "correctness", value: "partly", score: 0.5, actor: "user:ada", createdAt: "2026-11-19T00:00:01Z" })
  ));
  vi.spyOn(api, "addRunFeedback").mockImplementation(async (runId, request) => item("feedback_3", { ...request, runId, createdAt: "2026-11-19T00:00:03Z" }, runId));
  vi.spyOn(api, "getRun").mockImplementation(async (runId) => ({ id: runId, status: "succeeded", output: { content: "Tomorrow." } }) as never);
  vi.spyOn(api, "deleteRunFeedback").mockImplementation(async (runId, id) => ({ protocol: "studio-run-feedback/1", id, runId, deleted: true }));
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("feedback on a run", () => {
  it("lists the run's feedback newest first, with who left it and its comment", async () => {
    await mount();
    expect(api.listRunFeedback).toHaveBeenCalledExactlyOnceWith("A");
    expect(rows()).toHaveLength(2);
    for (const text of ["Thumbs up", "Clear and short", "you"]) expect(rows()[0]).toContain(text);
    for (const text of ["correctness", "partly", "ada"]) expect(rows()[1]).toContain(text);
  });
  it("API writes say source api and the Studio page says studio: the page labels each write it makes", async () => {
    const mounted = await mount();
    click(mounted, "run-feedback-up"); await mounted.settle();
    expect(vi.mocked(api.addRunFeedback).mock.calls[0]?.[2]).toEqual({ source: "studio" });
  });
  it("tells the answer's own review card of a rating that was given and of one that was removed", async () => {
    vi.stubGlobal("window", new EventTarget());
    try {
      const { onReviewSaved } = await import("../annotation-queues/review-events.js");
      const told = vi.fn(), stop = onReviewSaved(told);
      const mounted = await mount();
      click(mounted, "run-feedback-up"); await mounted.settle();
      expect(told).toHaveBeenCalledTimes(1);
      click(mounted, "run-feedback-remove"); await mounted.settle();
      expect(told).toHaveBeenCalledTimes(2);
      vi.mocked(api.addRunFeedback).mockRejectedValueOnce(new Error("offline"));
      click(mounted, "run-feedback-down"); await mounted.settle();
      expect(told).toHaveBeenCalledTimes(2);
      stop();
    } finally { vi.unstubAllGlobals(); }
  });
  it("the form is one control, Rate this run, until a person opens it; its comment is kept while it is closed", async () => {
    const mounted = await mount();
    const expanded = () => (controls(mounted.tree, "run-feedback-open")[0]!.props as Record<string, unknown>)["aria-expanded"];
    const form = () => controls(mounted.tree, "run-feedback-comment")[0]!;
    expect(expanded()).toBe(false);
    change(mounted, "run-feedback-comment", "Keep me");
    click(mounted, "run-feedback-open");
    expect(expanded()).toBe(true);
    click(mounted, "run-feedback-open");
    expect(expanded()).toBe(false);
    expect(form().props.value).toBe("Keep me");
  });
  it("shows a boolean score and leaves out the unsent comment, score and correction of an item", async () => {
    vi.mocked(api.listRunFeedback).mockResolvedValue(list(item("feedback_9", { key: "correct", value: null, score: true }), item("feedback_8", { score: null, comment: null })));
    await mount();
    expect(rows()[0]).toContain("Yes");
    expect(rows()[0]).not.toContain("Score");
    expect(rows()[0]).not.toContain("null");
    expect(rows()[1]).not.toContain("Score");
    expect(rows()[1]).not.toContain("null");
  });
  it("says when a run has no feedback yet, distinct from loading", async () => {
    const pending = deferred<StudioRunFeedbackList>();
    vi.mocked(api.listRunFeedback).mockReturnValue(pending.promise);
    const mounted = await mount();
    expect(html()).toContain("Loading feedback");
    pending.resolve(list()); await mounted.settle();
    expect(html()).toContain("No feedback on this run yet.");
  });
  it("sends a thumbs up with the comment, then shows it first and clears the comment", async () => {
    const mounted = await mount();
    change(mounted, "run-feedback-comment", "  Exactly right  ");
    click(mounted, "run-feedback-up"); await mounted.settle();
    expect(api.addRunFeedback).toHaveBeenCalledExactlyOnceWith("A", { key: "thumbs", value: true, score: 1, comment: "Exactly right" }, { source: "studio" });
    // The caller's own thumb from before gave way to it; the other person's judgement stays.
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain("Exactly right");
    expect(rows()[1]).toContain("correctness");
    expect(controls(mounted.tree, "run-feedback-comment")[0]!.props.value).toBe("");
  });
  it("a person who changes their mind has one rating: the new thumb is saved first, then the page's earlier one goes", async () => {
    const order: string[] = [];
    vi.stubGlobal("window", new EventTarget());
    try {
      const { onReviewSaved } = await import("../annotation-queues/review-events.js");
      const stop = onReviewSaved(() => order.push("told"));
      vi.mocked(api.addRunFeedback).mockImplementation(async (runId, request) => { order.push("add"); return item(`feedback_new_${order.length}`, { ...request, runId }, runId); });
      vi.mocked(api.deleteRunFeedback).mockImplementation(async (runId, id) => { order.push(`delete ${id}`); return { protocol: "studio-run-feedback/1", id, runId, deleted: true }; });
      const mounted = await mount();
      expect(renderToStaticMarkup(controls(mounted.tree, "run-feedback-replaces")[0]!)).toContain("You rated this run already: Thumbs up. A new rating takes its place.");
      click(mounted, "run-feedback-down"); await mounted.settle();
      click(mounted, "run-feedback-up"); await mounted.settle();
      expect(order).toEqual(["add", "delete feedback_2", "told", "add", "delete feedback_new_1", "told"]);
      expect(rows().map((row) => /Thumbs (up|down)/.exec(row)?.[0])).toEqual(["Thumbs up", undefined]);
      stop();
    } finally { vi.unstubAllGlobals(); }
  });
  it("leaves the thumb of another person, of a script and any other judgement of the caller", async () => {
    vi.mocked(api.listRunFeedback).mockResolvedValue(list(
      item("feedback_other", { actor: "user:ada", mine: false }), item("feedback_script", { source: "api", mine: true }), item("feedback_quality", { key: "Answer quality", mine: true })
    ));
    const mounted = await mount();
    expect(controls(mounted.tree, "run-feedback-replaces")).toHaveLength(0);
    click(mounted, "run-feedback-down"); await mounted.settle();
    expect(api.deleteRunFeedback).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(4);
  });
  it("keeps the right answer of the rating it replaces, unless another one is written", async () => {
    vi.mocked(api.listRunFeedback).mockResolvedValue(list(item("feedback_2", { value: false, score: 0, correction: "Today.", mine: true })));
    const mounted = await mount();
    expect(renderToStaticMarkup(controls(mounted.tree, "run-feedback-replaces")[0]!)).toContain("the right answer you wrote stays");
    click(mounted, "run-feedback-up"); await mounted.settle();
    expect(vi.mocked(api.addRunFeedback).mock.calls[0]?.[1]).toEqual({ key: "thumbs", value: true, score: 1, correction: "Today." });
  });
  it("says that both count when the earlier rating cannot be removed, and removes nothing when the new one is not saved", async () => {
    vi.mocked(api.deleteRunFeedback).mockRejectedValue(new Error("offline"));
    const mounted = await mount();
    click(mounted, "run-feedback-down"); await mounted.settle();
    expect(html()).toContain("your earlier rating could not be removed, so both count");
    expect(rows()).toHaveLength(3);
    vi.mocked(api.deleteRunFeedback).mockClear();
    vi.mocked(api.addRunFeedback).mockRejectedValue(new Error("offline"));
    click(mounted, "run-feedback-up"); await mounted.settle();
    expect(api.deleteRunFeedback).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(3);
  });
  it("sends a thumbs down without a comment when none is written", async () => {
    const mounted = await mount();
    click(mounted, "run-feedback-down"); await mounted.settle();
    expect(api.addRunFeedback).toHaveBeenCalledExactlyOnceWith("A", { key: "thumbs", value: false, score: 0 }, { source: "studio" });
    expect(rows()[0]).toContain("Thumbs down");
  });
  it("never shows a disabled control: while saving the buttons give way to a status line", async () => {
    const pending = deferred<StudioRunFeedback>();
    vi.mocked(api.addRunFeedback).mockReturnValue(pending.promise);
    const mounted = await mount();
    click(mounted, "run-feedback-up");
    expect(html()).toContain("Saving feedback");
    expect(controls(mounted.tree, "run-feedback-up")).toHaveLength(0);
    expect(html()).not.toContain("disabled");
    pending.resolve(item("feedback_3")); await mounted.settle();
    expect(controls(mounted.tree, "run-feedback-up")).toHaveLength(1);
  });
  it("keeps the comment and says why when saving fails", async () => {
    vi.mocked(api.addRunFeedback).mockRejectedValue(new Error("Store is read-only"));
    const mounted = await mount();
    change(mounted, "run-feedback-comment", "Keep me");
    click(mounted, "run-feedback-up"); await mounted.settle();
    expect(html()).toContain('role="alert"');
    expect(html()).toContain("Store is read-only");
    expect(controls(mounted.tree, "run-feedback-comment")[0]!.props.value).toBe("Keep me");
  });
  it("offers Remove only on your own feedback, and removes it", async () => {
    const mounted = await mount();
    expect(controls(mounted.tree, "run-feedback-remove")).toHaveLength(1);
    click(mounted, "run-feedback-remove"); await mounted.settle();
    expect(api.deleteRunFeedback).toHaveBeenCalledExactlyOnceWith("A", "feedback_2");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("correctness");
  });
  it("offers Remove where the server says the item is the caller's, whatever its actor, and not on an unmarked local item", async () => {
    vi.mocked(api.listRunFeedback).mockResolvedValue(list(
      item("feedback_local", { comment: "left by local", actor: "local" }),
      item("feedback_ada", { comment: "left by ada", actor: "user:ada", mine: true }),
      item("feedback_bob", { comment: "left by bob", actor: "user:bob", mine: false })
    ));
    const mounted = await mount();
    expect(rows().map((row) => row.includes("run-feedback-remove"))).toEqual([false, true, false]);
    click(mounted, "run-feedback-remove"); await mounted.settle();
    expect(api.deleteRunFeedback).toHaveBeenCalledExactlyOnceWith("A", "feedback_ada");
  });
  it("says plainly when the server refuses to remove someone else's feedback", async () => {
    vi.mocked(api.deleteRunFeedback).mockRejectedValue(new StudioClientError(403, "feedback_not_owned", "Not yours"));
    const mounted = await mount();
    click(mounted, "run-feedback-remove"); await mounted.settle();
    expect(html()).toContain("Only the person who left this feedback can remove it.");
    expect(rows()).toHaveLength(2);
  });
  it("shows read errors rather than an empty list", async () => {
    vi.mocked(api.listRunFeedback).mockRejectedValue(new Error("Feedback unavailable"));
    await mount();
    expect(html()).toContain("Feedback unavailable");
    expect(html()).not.toContain("No feedback on this run yet.");
  });
  it("waits for a ready connection and shows no control until then", async () => {
    gate.ready = false;
    const mounted = await mount();
    expect(api.listRunFeedback).not.toHaveBeenCalled();
    expect(controls(mounted.tree, "run-feedback-up")).toHaveLength(0);
    gate.ready = true; mounted.render(); await mounted.settle();
    expect(api.listRunFeedback).toHaveBeenCalledExactlyOnceWith("A");
  });
  it("fences a late A response after switching to B", async () => {
    const pending = deferred<StudioRunFeedbackList>();
    vi.mocked(api.listRunFeedback).mockImplementation(async (id) => id === "A" ? pending.promise : list(item("feedback_b", { comment: "from B" }, "B")));
    const mounted = await mount(); target = "B"; mounted.render(); await mounted.settle();
    pending.resolve(list(item("feedback_a", { comment: "from A" }))); await mounted.settle();
    expect(html()).toContain("from B"); expect(html()).not.toContain("from A");
  });
  it("ignores inherited fields on a stored item", async () => {
    const forged = item("feedback_9", { key: "correctness", value: "ok" });
    Reflect.deleteProperty(forged, "comment");
    Object.setPrototypeOf(forged, { comment: "forged comment" });
    vi.mocked(api.listRunFeedback).mockResolvedValue(list(forged));
    await mount();
    expect(html()).not.toContain("forged comment");
  });

  it("keeps the right answer with the rating, begun from the run's own, and shows the two beside each other", async () => {
    const mounted = await mount();
    expect(api.getRun).not.toHaveBeenCalled();
    click(mounted, "run-feedback-open"); await mounted.settle();
    expect(controls(mounted.tree, "run-feedback-correction")).toHaveLength(0);
    click(mounted, "run-feedback-correction-open");
    click(mounted, "run-feedback-correction-start");
    const field = () => (controls(mounted.tree, "run-feedback-correction")[0]!.props as { value: string }).value;
    expect(field()).toBe("Tomorrow.");
    expect(controls(mounted.tree, "run-feedback-correction-start")).toHaveLength(0);
    change(mounted, "run-feedback-correction", "Today, at 5 pm.");
    click(mounted, "run-feedback-down"); await mounted.settle();
    expect(vi.mocked(api.addRunFeedback).mock.calls[0]?.[1]).toEqual({ key: "thumbs", value: false, score: 0, correction: "Today, at 5 pm." });
    expect(field()).toBe("");
    expect(rows()[0]).toMatch(/It answered.*Tomorrow\..*The right answer.*Today, at 5 pm\./s);
    expect(rows()[1]).not.toContain("The right answer");
  });
  it("says that a right answer is too long, and keeps it", async () => {
    const mounted = await mount(), long = "\u00e9".repeat(40_000);
    click(mounted, "run-feedback-correction-open");
    change(mounted, "run-feedback-correction", long);
    click(mounted, "run-feedback-down"); await mounted.settle();
    expect(api.addRunFeedback).not.toHaveBeenCalled();
    expect(html()).toContain("The right answer is too long: at most 64 KB are kept.");
    expect((controls(mounted.tree, "run-feedback-correction")[0]!.props as { value: string }).value).toBe(long);
  });
});
