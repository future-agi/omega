import { expect, it } from "vitest";
import { getRunCalls, getRunTotals, getRunTrace, getRunTraceTree, STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema } from "@omega/studio-protocol";
import { askCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

it.each([["local", "auto", false], ["off", "off", false], ["off", "auto", true]] as const)(
  "serves the asked run's failed model request (lane %s, streaming %s, streaming provider %s)", async (contentLane, streaming, streamProvider) => {
  const s = await serveAsk({ contentLane, streaming, streamProvider, peers: [{ id: "archivist" }], script: {
    concierge: (request) => toolTurns(request).length ? "Cannot relay." : askCall({ agent: "archivist", request: "Check the records." }),
    archivist: (request) => {
      if (toolTurns(request).length) throw new Error("scripted model failure");
      return { content: "", toolCalls: [{ id: "probe", name: "tenancy_probe", arguments: {} }] };
    }
  } });
  try {
    const root = await s.chat("Ask about the records.");
    expect(root.status).toBe("succeeded");
    expect(parsed(toolTurns(s.requestsOf("concierge").at(-1)!)[0])).toMatchObject({ status: "failed", code: "ask_target_failed" });
    const child = (await getRunTraceTree(s.client, root.id)).askedRuns?.[0]?.toRunId;
    expect(child).toMatch(/^run_/);
    expect(s.requestsOf("archivist")).toHaveLength(2);
    const calls = await getRunCalls(s.client, child!, "archivist");
    expect(calls.calls.map(({ kind }) => kind)).toEqual(["model", "tool", "model"]);
    expect(calls.calls[2]?.call).toMatchObject({ model: "ask-serve-scripted", turn: 1, startedAt: expect.any(String), durationMs: expect.any(Number),
      status: "failed", usage: null, toolCalls: [], content: null });
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioModelCall" }, calls.calls[2]?.call,
      { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    expect(JSON.stringify(calls.calls[2])).not.toContain("scripted model failure");
    const tree = await getRunTraceTree(s.client, child!);
    expect(tree.nodes.filter(({ kind }) => kind === "model").map(({ status }) => status)).toEqual(["succeeded", "failed"]);
    const trace = await getRunTrace(s.client, child!);
    expect(trace.spans.filter(({ kind }) => kind === "model").map(({ status }) => status)).toEqual(["succeeded", "failed"]);
    await expect(getRunTotals(s.client, child!)).resolves.toMatchObject({ modelCalls: 2, tokens: { reportedCalls: 0 } });
  } finally { await s.close(); }
});
