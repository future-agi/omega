import { afterEach, describe, expect, it } from "vitest";
import { getRunCalls, getRunTotals, getRunTrace, getRunTraceTree, isJsonObject } from "@omega/studio-protocol";
import { askCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const request = { agent: "travel-desk", request: "Which train should I take?" };

function resultField(turn: string | undefined, key: string): unknown {
  const result = parsed(turn);
  return Object.hasOwn(result, key) ? result[key] : undefined;
}

function startedRunOf(s: Awaited<ReturnType<typeof serveAsk>>, agentId: string): string | undefined {
  return s.events("run.started").find(({ data }) => isJsonObject(data) && Object.hasOwn(data, "agentId") && data.agentId === agentId)?.runId;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("round 5: served asked-run evidence", () => {
  it("records the outcome of a nested ask made after the root turn settled", async () => {
    const release = deferred<void>();
    const nestedResult = deferred<string>();
    const s = await serveAsk({
      peers: [{ id: "travel-desk" }, { id: "rail-desk" }],
      askAgents: { maxDepth: 3 },
      script: {
        concierge: (req) => toolTurns(req).length ? "I sent the request." : askCall({ ...request, wait: "handle" }),
        "travel-desk": async (req) => {
          const [result] = toolTurns(req);
          if (result !== undefined) { nestedResult.resolve(result); return "Rail schedules checked."; }
          await release.promise;
          return askCall({ agent: "rail-desk", request: "Which train is fastest?" }, "nested-send");
        },
        "rail-desk": "Take the 07:40 train."
      }
    });
    cleanups.push(async () => { release.resolve(); await s.close(); });
    const root = await s.chat("Check the train schedule.");
    expect(root.status).toBe("succeeded");
    const askingId = startedRunOf(s, "travel-desk")!;
    expect(await s.client.getRun(askingId)).toMatchObject({ status: "running", askedBy: { runId: root.id, callId: "ask-1" } });
    expect(s.requestsOf("rail-desk")).toHaveLength(0);
    release.resolve();
    const outcome = await nestedResult.promise;
    await expect.poll(async () => (await s.client.getRun(askingId)).status).toBe("succeeded");

    const status = resultField(outcome, "status");
    const childId = startedRunOf(s, "rail-desk");
    const askingRun = await s.client.getRun(askingId);
    const tree = await getRunTraceTree(s.client, askingId);
    const trace = await getRunTrace(s.client, askingId);
    const callPage = await getRunCalls(s.client, askingId, "travel-desk");
    const outcomeOn = { status, agentId: "rail-desk" };
    expect.soft(askingRun.askCalls).toContainEqual(expect.objectContaining({ callId: "nested-send", ask: expect.objectContaining(outcomeOn) }));
    expect.soft(callPage.calls).toContainEqual(expect.objectContaining({
      kind: "tool", call: expect.objectContaining({ callId: "nested-send", ask: expect.objectContaining(outcomeOn) })
    }));
    expect.soft(tree.nodes).toContainEqual(expect.objectContaining({
      kind: "tool", call: expect.objectContaining({ callId: "nested-send", ask: expect.objectContaining(outcomeOn) })
    }));
    for (const [surface, list] of [["tree", tree.askedRuns], ["trace", trace.askedRuns]] as const) {
      const entry = list?.find(({ askCallId, callId }) => (askCallId ?? callId) === "nested-send");
      expect.soft(entry, `${surface}: nested-send has a visible outcome in the asked-run list`).toMatchObject(outcomeOn);
      if (childId !== undefined && status === "done") {
        expect.soft(entry?.toRunId ?? entry?.runId, `${surface}: nested-send links to the run that actually ran`).toBe(childId);
      }
    }
    if (childId !== undefined && status === "done") {
      await expect(s.client.getRun(childId)).resolves.toMatchObject({
        status: "succeeded", askedBy: { runId: askingId, callId: "nested-send" }
      });
    } else {
      expect(["refused", "not_sent"]).toContain(status);
      expect(resultField(outcome, "code")).toEqual(expect.stringMatching(/\S/));
      expect(resultField(outcome, "message")).toEqual(expect.stringMatching(/\S/));
      expect(s.requestsOf("rail-desk")).toHaveLength(0);
    }
  });

  it.each(["local", "off"] as const)("serves the failed model request on the asked run's %s lane", async (contentLane) => {
    const s = await serveAsk({
      contentLane,
      peers: [{ id: "travel-desk" }],
      script: {
        concierge: (req) => toolTurns(req).length ? "I couldn't get a reply." : askCall(request),
        "travel-desk": () => { throw new Error("scripted model request failed"); }
      }
    });
    cleanups.push(s.close);
    const parent = await s.chat("Check the train schedule.");
    const childId = startedRunOf(s, "travel-desk")!;
    expect(s.requestsOf("travel-desk")).toHaveLength(1);
    await expect(s.client.getRun(childId)).resolves.toMatchObject({ status: "failed", askedBy: { runId: parent.id, callId: "ask-1" } });

    const tree = await getRunTraceTree(s.client, childId);
    const calls = await getRunCalls(s.client, childId, "travel-desk");
    const trace = await getRunTrace(s.client, childId);
    const failedRequest = expect.objectContaining({ kind: "model", call: expect.objectContaining({ model: "ask-serve-scripted", usage: null }) });
    expect.soft(tree.nodes.filter((row) => row.kind === "model"), "asked-run trace tree model rows").toEqual([failedRequest]);
    expect.soft(calls.calls, "asked-run calls model rows").toEqual([failedRequest]);
    expect.soft(trace.spans.filter((span) => span.kind === "model"), "asked-run trace model spans").toHaveLength(1);
    await expect.soft(getRunTotals(s.client, childId)).resolves.toMatchObject({ modelCalls: 1, tokens: { reportedCalls: 0 } });
  });
});
