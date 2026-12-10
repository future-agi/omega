// Real serializer, content/redaction path, recorder, file-backed log and raw-stream follower; no provider/network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentWorkflowStreamEventToJson, type AgentWorkflowStreamEvent, type WorkflowAgentStepHookContext } from "@omega/core";
import { parseStudioModelGatewayEvent } from "@omega/studio-protocol";
import { workflow as supportTools } from "../../fixtures/studio-fixture/entries/support-tools.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioRunRecorder } from "../runs/checkpoint-persistence.js";
import { readStudioRun } from "../runs/run-view.js";
import { contentLaneEvent } from "../content-lane/content-lane.js";
import { createLaneRedaction } from "../stream/modes/lane-redaction.js";
import { followStudioRun } from "../stream/run-follow.js";
import { studioCallStepHooks } from "./step-hooks.js";

const gatewayId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const context = { runId: "runtime", turn: 0, model: "demo", agent: { instructions: "PROMPT_PRIVATE" } };

describe("gateway evidence is durable before a response completes", () => {
  for (const lane of ["local", "off"] as const) for (const status of ["cancelled", "interrupted", "failed"] as const) {
    it(`${lane}: preserves stream-start evidence through ${status}, exit durability and store reopen`, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "studio-gateway-evidence-"));
      const location = path.join(dir, "studio.sqlite");
      let store = await StudioDevStore.open({ location });
      try {
        const owner = { pid: process.pid, server: "synthetic-server", attempt: "synthetic-attempt" };
        const recorder = new StudioRunRecorder(store.index, store.events, owner, {
          kind: "new", runId: "durable-run", workflow: supportTools.workflow, input: { input: "synthetic input" }
        }, false);
        const redact = createLaneRedaction(undefined);
        const hooks = studioCallStepHooks({ toolOf: () => undefined, emit: async (event) => {
          // The worker representation followed by the parent's normal recording seam.
          const wire = JSON.parse(JSON.stringify(agentWorkflowStreamEventToJson(event))) as AgentWorkflowStreamEvent;
          const kept = contentLaneEvent(wire, lane);
          if (kept !== undefined) recorder.record(redact(kept));
        } }).agentRunOptions!({ workflow: supportTools.workflow, workflowRunId: "execution-continue", traceId: "trace",
          node: { id: "draft", kind: "agent" }, runInput: { input: "PROMPT_PRIVATE" }
        } as unknown as WorkflowAgentStepHookContext);
        const event = { kind: "model.stream.started", gatewayEvidence: Object.freeze({ dispatched: true,
          requestId: gatewayId, clientRequestId: "client-demo-a" }),
          metadata: { dispatched: false, request_id: "NOT_PERSISTED" }, body: "BODY_NOT_PERSISTED" };
        await hooks.onModelStreamEvent!(event as never, context as never);
        // No completion and no checkpoint: evidence is already on disk before a body byte.
        expect(store.events.count("durable-run")).toBe(1);
        await hooks.onModelStreamEvent!({ kind: "model.stream.delta", content: "PARTIAL_PRIVATE" } as never, context as never);
        await hooks.onModelStreamEvent!({ kind: "model.stream.failed" } as never, context as never);
        const recorded = store.events.list("durable-run")[0]!.event;
        expect(parseStudioModelGatewayEvent(recorded)?.metadata.gatewayRequest.evidence).toEqual({
          dispatched: true, gatewayRequestId: gatewayId, clientRequestId: "client-demo-a"
        });
        recorder.settle({ status: "failed", steps: [], checkpoints: [] } as never, status);
        store.close(); store = await StudioDevStore.open({ location });
        const stored = JSON.stringify(store.events.list("durable-run"));
        for (const forbidden of ["rawHeaders", "NOT_PERSISTED", "BODY_NOT_PERSISTED", "PROMPT_PRIVATE", "PARTIAL_PRIVATE", "studio.model.called"]) {
          expect(stored).not.toContain(forbidden);
        }
        expect(stored).toContain(gatewayId); expect(stored).toContain("client-demo-a");
        // Final run lookup may fail; raw replay must deliver evidence before its terminal error.
        const registry = { active: new Map(), failures: new Map([["durable-run", Error("failed finalization")]]) };
        const reads = { runs: store.runs, index: store.index, events: store.events, registry };
        await expect(readStudioRun(reads as never, "durable-run", { active() {}, stored() {} })).rejects.toMatchObject({ code: "run_failed" });
        const frames: string[] = [];
        const follower = followStudioRun({ devStore: store, reads, calls: { contentLane: lane } } as never, "durable-run", 0, {
          event: (_seq, value) => { frames.push(String(value.kind)); }, replayed: () => { frames.push("studio.replayed"); },
          end: () => { frames.push("studio.end"); }, error: () => { frames.push("studio.error"); }
        });
        await follower.ready; follower.stop();
        expect(frames).toEqual(["studio.model.gateway", "studio.replayed", "studio.error"]);
      } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
    });
  }
});
