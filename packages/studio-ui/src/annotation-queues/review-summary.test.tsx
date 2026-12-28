// The review summary on a run: who rated it, each judgement in words, the comment, when, and a way to the Review sheet.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunFeedback } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ReviewSummary } from "./ReviewSummary.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only" });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const item = (id: string, fields: Partial<StudioRunFeedback> = {}, runId = "A"): StudioRunFeedback => ({
  protocol: "studio-run-feedback/1", id, runId, key: "helpful", value: true, score: 1, comment: null, correction: null, source: "studio", actor: "user:ada", createdAt: new Date(Date.now() - 3 * 60_000).toISOString(), ...fields
});
const list = (...feedback: StudioRunFeedback[]) => ({ protocol: "studio-run-feedback/1" as const, feedback, nextCursor: null });
let host: ActionHost | undefined;
let target = "A";
const html = () => renderToStaticMarkup(host!.tree);
async function mount() {
  host = new ActionHost(() => <ReviewSummary runId={target} />);
  await host.settle();
}
beforeEach(() => { target = "A"; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); h.openDrawer.mockClear(); });

describe("review summary on a run", () => {
  it("shows who rated, each judgement in words with its criterion title, the comment and the time", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(
      item("f1", { key: "answer_quality", value: "Good", score: 4, comment: "Cited the right policy" }),
      item("f2", { key: "helpful", value: false, score: 0 })
    ));
    await mount();
    const shown = html();
    expect(api.listRunFeedback).toHaveBeenCalledWith("A");
    for (const text of ["ada", "Answer quality", "Good (4 of 5)", "Helpful", "Thumbs down", "Cited the right policy"]) expect(shown).toContain(text);
    expect(shown).toMatch(/3 minutes ago|3 min/);
    expect(shown).not.toContain("answer_quality");
  });
  it("shows the right answer a reviewer wrote", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(item("f1", { value: false, score: 0, correction: "Your parcel leaves today." }), item("f2")));
    await mount();
    expect(controls(host!.tree, "right-answer")).toHaveLength(1);
    expect(html()).toContain("Your parcel leaves today.");
    expect(html()).not.toContain("It answered");
  });
  it("reads again when a review is saved, so a fresh judgement shows without a reload", async () => {
    const spy = vi.spyOn(api, "listRunFeedback").mockResolvedValueOnce(list()).mockResolvedValue(list(item("f1")));
    vi.stubGlobal("window", new EventTarget());
    try {
      await mount();
      expect(html()).not.toContain("Reviewed");
      const { announceReviewSaved } = await import("./review-events.js");
      announceReviewSaved();
      await host!.settle();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(html()).toContain("Reviewed");
    } finally { vi.unstubAllGlobals(); }
  });
  it("names a thumb once, without its key", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(item("f1", { key: "thumbs", value: false, score: 0 })));
    await mount();
    expect(html()).toContain("<p><strong>Thumbs down</strong></p>");
  });
  it("opens the Review sheet from its button", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(item("f1")));
    await mount();
    const buttons = controls(host!.tree, "review-summary-open");
    expect(buttons.length).toBe(1);
    expect(html()).toContain("Open the review queues");
    click(host!, "review-summary-open");
    expect(h.openDrawer).toHaveBeenCalledWith("review", ...[]);
    expect(h.openDrawer.mock.calls[0]?.[0]).toBe("review");
  });
  it("draws nothing when the run has no feedback", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list());
    await mount();
    expect(html()).toBe("");
  });
  it("draws nothing when the feedback is not from a review (api source only)", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(item("f1", { source: "api" })));
    await mount();
    expect(html()).toBe("");
  });
  it("draws nothing, and no error, when the read fails", async () => {
    vi.spyOn(api, "listRunFeedback").mockRejectedValue(new Error("boom"));
    await mount();
    expect(html()).toBe("");
  });
  it("reads again for another run and does not show the old run's feedback", async () => {
    vi.spyOn(api, "listRunFeedback").mockImplementation(async (runId) =>
      runId === "A" ? list(item("f1", { comment: "About A" })) : list(item("f2", { comment: "About B" }, "B")));
    await mount();
    expect(html()).toContain("About A");
    target = "B";
    host!.render();
    await host!.settle();
    expect(api.listRunFeedback).toHaveBeenCalledWith("B");
    expect(html()).toContain("About B");
    expect(html()).not.toContain("About A");
  });
});

describe("team note on a run", () => {
  it("shows the score and the team note together", async () => {
    vi.spyOn(api, "listRunFeedback").mockResolvedValue(list(
      item("f1", { key: "helpful", value: true, score: 1 }),
      item("f2", { key: "team_note", value: null, score: null, comment: "Check the refund wording" })
    ));
    await mount();
    const shown = html();
    for (const text of ["Thumbs up", "Team note", "Check the refund wording"]) expect(shown).toContain(text);
  });
});
