// Feedback written by a queue review (source "studio", with a comment) shows on the run record.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { RunFeedback } from "../evaluators/RunFeedback.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs/run_aaaa1111/feedback") {
    return new Response(JSON.stringify({ protocol: "studio-run-feedback/1", nextCursor: null, feedback: [{
      protocol: "studio-run-feedback/1", id: "feedback_7", runId: "run_aaaa1111", key: "helpful", value: "yes", score: 1,
      comment: "Cited the right refund policy", correction: null, source: "studio", actor: "user:ada", createdAt: "2026-11-19T00:00:00Z"
    }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("{}", { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

describe("feedback from a review on the run record", () => {
  it("shows the reviewer's comment, key and name", async () => {
    host = new ActionHost(() => <RunFeedback runId="run_aaaa1111" />);
    await host.settle();
    const shown = renderToStaticMarkup(host.tree);
    expect(shown).toContain("Cited the right refund policy");
    expect(shown).toContain("helpful");
    expect(shown).toContain("ada");
  });
});

describe("judgements in words on the run record", () => {
  it("shows a five-step judgement as words, with no raw key: value or Score text", async () => {
    const original = fakeFetch;
    const spy = vi.spyOn(api, "listRunFeedback").mockResolvedValue({ protocol: "studio-run-feedback/1", nextCursor: null, feedback: [
      { protocol: "studio-run-feedback/1", id: "f1", runId: "run_aaaa1111", key: "answer_quality", value: "Good", score: 4, comment: null, correction: null, source: "studio", actor: "local", createdAt: "2026-11-19T00:00:00Z" },
      { protocol: "studio-run-feedback/1", id: "f2", runId: "run_aaaa1111", key: "helpful", value: false, score: 0, comment: null, correction: null, source: "studio", actor: "local", createdAt: "2026-11-19T00:00:00Z" }
    ] });
    void original;
    host = new ActionHost(() => <RunFeedback runId="run_aaaa1111" />);
    await host.settle();
    const shown = renderToStaticMarkup(host.tree);
    spy.mockRestore();
    expect(shown).toContain("Answer quality");
    expect(shown).toContain("Good (4 of 5)");
    expect(shown).toContain("Thumbs down");
    expect(shown).not.toContain("answer_quality: Good");
    expect(shown).not.toContain("Score:");
  });
});

describe("time on the run record", () => {
  it("shows how long ago, with the exact time as a tooltip, not the raw timestamp as text", async () => {
    host = new ActionHost(() => <RunFeedback runId="run_aaaa1111" />);
    await host.settle();
    const shown = renderToStaticMarkup(host.tree);
    expect(shown).toMatch(/\d+ days? ago/);
    expect(shown).not.toMatch(/>2026-11-19T00:00:00Z</);
    expect(shown).toContain('title="2026-11-19T00:00:00Z"');
  });
});
