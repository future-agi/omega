import { expect, it } from "vitest";
import { getRunCalls, getRunTrace, getRunTraceTree, STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema } from "@omega/studio-protocol";
import { askCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

it.each(["answer", "handle"] as const)("keeps a nested ask started after the root settles (wait: %s)", async (wait) => {
  const release = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const s = await serveAsk({ contentLane: wait === "handle" ? "off" : "local", peers: [{ id: "archivist" }, { id: "vault" }], script: {
    concierge: (request) => toolTurns(request).length ? "Ask sent." : askCall({ agent: "archivist", request: "Check the records.", wait: "handle" }),
    archivist: async (request) => {
      if (toolTurns(request).length) return "Checked.";
      await release.promise;
      return askCall({ agent: "vault", request: "Check the vault.", wait }, "nested-send");
    },
    vault: async () => {
      if (wait === "handle") await answer.promise;
      return "Found it.";
    }
  } });
  try {
    const root = await s.chat("Ask without waiting.");
    expect(root.status).toBe("succeeded");
    expect(s.requestsOf("vault")).toHaveLength(0);
    const childId = (await getRunTraceTree(s.client, root.id)).askedRuns?.[0]?.toRunId;
    expect(childId).toMatch(/^run_/);
    await expect(s.client.getRun(childId!)).resolves.toMatchObject({ status: "running", askedBy: { runId: root.id, callId: "ask-1" } });
    release.resolve();
    await expect.poll(async () => (await s.client.getRun(childId!)).status).toBe("succeeded");
    const outcome = parsed(toolTurns(s.requestsOf("archivist").at(-1)!)[0]);
    if (wait === "handle") expect(outcome).toMatchObject({ status: "running" });
    else expect(outcome).toMatchObject({ status: "done", answer: "Found it.", runId: expect.stringMatching(/^run_/) });
    const nestedId = s.events("run.started").find(({ data }) => Object.hasOwn(data, "agentId") && data.agentId === "vault")?.runId;
    expect(nestedId).toMatch(/^run_/);
    const link = [{ toRunId: nestedId, askCallId: "nested-send", agentId: "vault" }];
    const status = wait === "handle" ? "open" : "done";
    const call = { callId: "nested-send", ask: { status, runId: nestedId } };
    await expect(s.client.getRun(childId!)).resolves.toMatchObject({ askCalls: [call] });
    await expect(getRunTrace(s.client, childId!)).resolves.toMatchObject({ askedRuns: link });
    const tree = await getRunTraceTree(s.client, childId!);
    expect(tree.askedRuns).toMatchObject(link);
    // A retained run is separate from the historical outcome: the answer was not part of a returned handle.
    const expectedCall = wait === "handle" ? { callId: "nested-send", askedRunId: nestedId, ask: { status, runId: null } } : call;
    expect.soft(tree.nodes.filter((node) => node.kind === "tool")).toMatchObject([{ call: expectedCall }]);
    const calls = await getRunCalls(s.client, childId!, "archivist");
    const tools = calls.calls.filter((row) => row.kind === "tool");
    expect.soft(tools).toMatchObject([{ call: expectedCall }]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioNodeToolCall" }, tools[0]?.call,
      { components: { schemas: STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    await expect(s.client.getRun(nestedId!)).resolves.toMatchObject({
      status: wait === "handle" ? "running" : "succeeded", askedBy: { runId: childId, callId: "nested-send" }
    });
    answer.resolve();
    await expect.poll(async () => (await s.client.getRun(nestedId!)).status).toBe("succeeded");
    await s.client.deleteRun(root.id);
    await expect(s.client.getRun(nestedId!)).rejects.toMatchObject({ status: 404 });
  } finally {
    release.resolve();
    answer.resolve();
    await s.close();
  }
});
