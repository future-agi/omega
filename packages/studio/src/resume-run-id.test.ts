// A Studio resume names the run it resumes to core (resume option runId), so core's warnings about the resume (a
// workflowResumes key no pause takes) name the Studio run id the page shows, not a checkpoint id.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const workflow: AgentWorkflow = {
  id: "wait", name: "Wait", nodes: [{ id: "reply", kind: "wait", config: { resumeKey: "answer", reason: "Reply" } }], edges: []
};

const handles: StudioServerHandle[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(handles.splice(0).map((handle) => handle.close())); });
const post = (server: StudioServerHandle, route: string, body: unknown) => fetch(server.url + route, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});

describe("Studio resume names the run it resumes", () => {
  it("STUDIO-RESUME-PASSES-RUN-ID passes the Studio run's id to core's resume as runId", async () => {
    const resume = vi.spyOn(AgentWorkflowRunner.prototype, "resume");
    const server = await startStudioServer({ token: TOKEN, store: new InMemoryWorkflowRunStore(), fixture: { workflow } });
    handles.push(server);
    const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json()) as { id: string; status: string; checkpoints: { id: string }[] };
    expect(parked.status).toBe("waiting");
    const resumed = await post(server, `/studio/v1/runs/${parked.id}/resume`, { checkpointId: parked.checkpoints.at(-1)!.id, metadata: { workflowResumes: { answer: "ok" } } });
    expect(resumed.status).toBe(200);
    expect(resume).toHaveBeenCalled();
    expect(resume.mock.calls.at(-1)![2]).toMatchObject({ runId: parked.id });
  });
});
