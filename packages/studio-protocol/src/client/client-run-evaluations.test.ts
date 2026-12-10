import { describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioClientOptions } from "./client.js";
import { STUDIO_RUN_EVALUATIONS_PROTOCOL } from "../run-evaluation.js";

const request = { evaluators: [{ ref: "quality@1" }] } as const;
const evaluation = {
  protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, id: "evaluation-1", runId: "run-1",
  evaluators: [{ kind: "workflow.status", id: "quality", source: { name: "quality", version: 1 } }],
  score: 1, passed: true, judges: [{ kind: "workflow.status", id: "quality", score: 1, passed: true, required: true, weight: 1, reason: "succeeded" }],
  createdAt: "2026-11-16T12:00:00.000Z"
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function setup() {
  const fetch = vi.fn<NonNullable<StudioClientOptions["fetch"]>>(async () => response(evaluation, 201));
  return { fetch, client: new StudioClient({ baseUrl: "https://studio.invalid/", token: "fixture", fetch }) };
}

describe("StudioClient run evaluations", () => {
  it("creates and lists evaluations through the namespaced runs block with encoded ids", async () => {
    const { client, fetch } = setup();
    const id = "run/with ?#%é", url = `https://studio.invalid/studio/v1/runs/${encodeURIComponent(id)}/evaluations`;
    expect(await client.runs.evaluate(id, request)).toEqual(evaluation);
    expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual(request);
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer fixture");
    fetch.mockResolvedValueOnce(response({ protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: [evaluation] }));
    expect(await client.runs.listEvaluations(id)).toEqual({ protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: [evaluation] });
    expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "GET" }));
  });

  it("validates requests before sending and rejects malformed successes", async () => {
    const { client, fetch } = setup();
    await expect(client.runs.evaluate("run-1", { evaluators: [] })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(response({ ...evaluation, score: "1" }, 201));
    await expect(client.runs.evaluate("run-1", request)).rejects.toThrow();
    fetch.mockResolvedValueOnce(response({ evaluations: [] }));
    await expect(client.runs.listEvaluations("run-1")).rejects.toThrow();
  });

  it.each([[404, "not_found"], [409, "run_not_terminal"], [409, "run_not_scorable"], [422, "invalid_experiment"]])
    ("preserves refusal %s %s", async (status, code) => {
      const { client, fetch } = setup();
      fetch.mockResolvedValueOnce(response({ error: { code, message: "refused" } }, Number(status)));
      await expect(client.runs.evaluate("run-1", request)).rejects.toMatchObject({ status, code, message: "refused" });
    });
});
