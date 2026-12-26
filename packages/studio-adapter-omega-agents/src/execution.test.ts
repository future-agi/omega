import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaAgent, observationMapper, readOmegaAgentSession, type OmegaAgentEvent } from "@omega/agent-harness/agents";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { checkpointApprovalBindings, type AgentWorkflowStreamEvent, type JsonObject } from "@omega/core";
import { omegaAgentEntry, omegaAgentEntryKind } from "./entry.js";
import { OBSERVATION_EVENT, omegaAgentSessionId } from "./execution.js";

const roots: string[] = [];
async function workspace() { const root = await mkdtemp(path.join(tmpdir(), "studio-agent-adapter-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });

describe("public Omega Agents handle bridge", () => {
  it("streams only real observations with independently reconstructed ids, tools and todos", async () => {
    const root = await workspace(); await writeFile(path.join(root, "evidence.txt"), "42");
    const raw: OmegaAgentEvent[] = [];
    const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: async () => {
      const handle = await createOmegaAgent({ workspaceRoot: root, provider: scriptedModel({ stream: true, turns: [
        { toolCalls: [call("plan", "omega_todo", { action: "add", title: "Check evidence" })] },
        { toolCalls: [call("read", "file_read", { path: "evidence.txt" })] }, "The answer is 42."
      ] }) });
      return { ...handle, async *stream(input) { for await (const event of handle.stream(input)) { raw.push(structuredClone(event)); yield event; } } };
    } });
    const body = omegaAgentEntryKind.load(entry), events: AgentWorkflowStreamEvent[] = [];
    const run = await body.fixture.app.runWorkflow(body.workflow, "Check it", { sessionId: "thread-a", onEvent: (e) => { events.push(e); } });
    expect(run.status).toBe("succeeded");
    const mapper = observationMapper({ streamId: run.id });
    const expected = raw.flatMap((e) => mapper.map(e));
    const actual = events.filter((e) => e.kind as string === OBSERVATION_EVENT).map((e) => e.metadata!.observation as JsonObject);
    expect(actual.map((e) => e.id)).toEqual(expected.map((e) => e.id));
    expect(actual.map((e) => e.kind)).toEqual(expected.map((e) => e.kind));
    expect(actual.some((e) => e.kind === "todo.updated")).toBe(true);
    expect(actual.some((e) => e.kind === "tool.started")).toBe(true);
    expect(events.map((e) => e.modelStream?.text ?? "").join("")).toBe("The answer is 42.");
    const session = await readOmegaAgentSession(root, omegaAgentSessionId("helper", "thread-a"));
    expect(session?.transcript.some((m) => m.content === "The answer is 42.")).toBe(true);
    expect(session?.todos.items[0]?.title).toBe("Check evidence");
  });

  it("recreates the handle and restores its own named session, with isolated threads", async () => {
    const root = await workspace();
    const providers: ReturnType<typeof scriptedModel>[] = [];
    const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: async () => {
      const provider = scriptedModel({ turns: ["Remembered."] }); providers.push(provider);
      return createOmegaAgent({ workspaceRoot: root, provider });
    } });
    for (const [thread, task] of [["one", "remember violet"], ["one", "what did I say?"], ["two", "new conversation"]]) {
      const { workflow, fixture } = omegaAgentEntryKind.load(entry);
      expect((await fixture.app.runWorkflow(workflow, task!, { sessionId: thread! })).status).toBe("succeeded");
    }
    expect(JSON.stringify(providers[1]!.requests[0]!.messages)).toContain("remember violet");
    expect(JSON.stringify(providers[2]!.requests[0]!.messages)).not.toContain("remember violet");
  });

  it("ends the run failed with the host's words, and starts no harness, when the host refuses the handle's model", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: ["Answered."] });
    const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "helper", name: "Helper", create: async () => createOmegaAgent({ workspaceRoot: root, provider }) }));
    const app = fixture.app as unknown as { modelRefusal?: (modelId: string) => Promise<string | undefined>; runWorkflow: typeof fixture.app.runWorkflow };
    const asked: string[] = [];
    app.modelRefusal = async (modelId) => { asked.push(modelId); return `${modelId} is refused`; };
    const refused = await app.runWorkflow(workflow, "hi", { sessionId: "one" });
    expect(refused).toMatchObject({ status: "failed", output: { error: `${provider.id} is refused` } });
    expect(provider.requests).toHaveLength(0);
    app.modelRefusal = async () => undefined;
    expect((await app.runWorkflow(workflow, "hi", { sessionId: "one" })).status).toBe("succeeded");
    expect(asked).toEqual([provider.id]);
  });

  it("asks the host again before it resumes an approved call", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "z.txt", content: "z" })] }, "Done."] });
    const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "helper", name: "Helper", create: async () => createOmegaAgent({ workspaceRoot: root, durableApprovals: true, provider }) }));
    const run = await fixture.app.runWorkflow(workflow, "Write z", { sessionId: "one" });
    expect(run.status).toBe("waiting");
    const checkpoint = run.checkpoints.at(-1)!;
    const [gate] = checkpointApprovalBindings(run.id, checkpoint);
    const app = fixture.app as unknown as { modelRefusal?: (modelId: string) => Promise<string | undefined> };
    app.modelRefusal = async (modelId) => `${modelId} is refused`;
    const refused = await fixture.app.resumeWorkflow(workflow, "Write z", { checkpoint, runId: run.id, previousSteps: run.steps, previousCheckpoints: run.checkpoints,
      metadata: { workflowApprovals: { [gate!.id]: true } } });
    expect(refused).toMatchObject({ status: "failed", output: { error: `${provider.id} is refused` } });
    expect(provider.requests).toHaveLength(1); // the turn before the approval
    expect(await readFile(path.join(root, "z.txt"), "utf8").catch(() => undefined)).toBeUndefined();
  });

  it("purgeOmegaAgentSessions erases the named threads' harness transcripts and leaves other threads", async () => {
    const root = await workspace();
    const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: async () => createOmegaAgent({ workspaceRoot: root, provider: scriptedModel({ turns: ["Remembered."] }) }) });
    const { workflow, fixture } = omegaAgentEntryKind.load(entry);
    for (const thread of ["one", "two"]) expect((await fixture.app.runWorkflow(workflow, "remember violet", { sessionId: thread })).status).toBe("succeeded");
    expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", "one"))).toBeDefined();
    const app = fixture.app as unknown as { purgeOmegaAgentSessions(ids: readonly string[]): Promise<number> };
    expect(await app.purgeOmegaAgentSessions(["one", "one"])).toBe(1);
    expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", "one"))).toBeUndefined();
    expect(await readOmegaAgentSession(root, omegaAgentSessionId("helper", "two"))).toBeDefined();
    expect(await app.purgeOmegaAgentSessions(["one"])).toBe(0);
  });

  it("never lets an inherited sessionId route a run into another durable conversation", async () => {
    const root = await workspace();
    const providers: ReturnType<typeof scriptedModel>[] = [];
    const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: async () => {
      const provider = scriptedModel({ turns: ["Noted."] }); providers.push(provider);
      return createOmegaAgent({ workspaceRoot: root, provider });
    } });
    const { workflow, fixture } = omegaAgentEntryKind.load(entry);
    expect((await fixture.app.runWorkflow(workflow, "remember violet", { sessionId: "victim" })).status).toBe("succeeded");
    // Options whose prototype answers sessionId (what a polluted Object.prototype does to every options object).
    const run = await fixture.app.runWorkflow(workflow, "new conversation", Object.create({ sessionId: "victim" }));
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(providers[1]!.requests[0]!.messages)).not.toContain("remember violet");
    const output = run.output as JsonObject;
    expect(output.omegaAgentSessionId).toBe(omegaAgentSessionId("helper", run.id));
    expect(output.omegaAgentSessionId).not.toBe(omegaAgentSessionId("helper", "victim"));
  });

  it("suspends a delegated specialist's guarded write in Studio and resumes the exact call", async () => {
    const root = await workspace(); const seen: Record<string, number> = {};
    const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "deleg", name: "Deleg", create: async () => createOmegaAgent({ workspaceRoot: root, durableApprovals: true,
      delegation: { subagents: [{ name: "writer", description: "writes", instructions: "SPECIALIST_FIXTURE", tools: ["file_write"] }] },
      provider: functionModel({ respond: (request) => {
        const specialist = JSON.stringify(request.messages).includes("SPECIALIST_FIXTURE"); const who = specialist ? "writer" : "main";
        const n = seen[who] = (seen[who] ?? 0) + 1;
        if (specialist) return n === 1 ? { toolCalls: [call("cw", "file_write", { path: "z.txt", content: "z" })] } : "child done";
        return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "writer", task: "write z" })] } : "parent done";
      } }) }) }));
    const run = await fixture.app.runWorkflow(workflow, "Delegate", { sessionId: "deleg-1" });
    expect(run.status).toBe("waiting");
    const waiting = run.steps[0]!.waiting as { approvalId: string; label: string; input: { requests: { callId: string }[] } };
    expect(waiting.input.requests[0]!.callId).toBe("cw");
    expect(waiting.label).toContain("writer");
    expect(await readFile(path.join(root, "z.txt"), "utf8").catch(() => undefined)).toBeUndefined();
    const checkpoint = run.checkpoints.at(-1)!;
    const [gate] = checkpointApprovalBindings(run.id, checkpoint);
    const resumed = await fixture.app.resumeWorkflow(workflow, "Delegate", { checkpoint, runId: run.id, previousSteps: run.steps, previousCheckpoints: run.checkpoints,
      metadata: { workflowApprovals: { [gate!.id]: true } } });
    expect(resumed.status).toBe("succeeded");
    expect(await readFile(path.join(root, "z.txt"), "utf8")).toBe("z");
  });

  it("keeps observation ids but excludes streamed model text when content is off", async () => {
    const root = await workspace();
    const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "off", name: "Off", create: () =>
      createOmegaAgent({ workspaceRoot: root, provider: scriptedModel({ stream: true, turns: ["private-streamed-text"] }) }) }));
    const events: AgentWorkflowStreamEvent[] = [];
    await fixture.app.runWorkflow(workflow, "hi", { studioContentLane: false, onEvent: (e) => { events.push(e); } });
    expect(events.filter((e) => e.kind === "workflow.model.stream")).toHaveLength(0);
    expect(JSON.stringify(events.filter((e) => e.kind as string === OBSERVATION_EVENT))).not.toContain("private-streamed-text");
  });

  it("refuses workflow-only controls before constructing a handle", async () => {
    let created = 0;
    const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "controls", name: "Controls", create: async () => {
      created++; throw new Error("must not create");
    } }));
    await expect(fixture.app.runWorkflow(workflow, "x", { metadata: { studioPreset: {} } })).rejects.toMatchObject({ status: 409 });
    await expect(fixture.app.runWorkflow(workflow, "x", { breakpoints: { before: ["agent"] } })).rejects.toMatchObject({ status: 409 });
    expect(created).toBe(0);
  });

  it("rejects an inherited descriptor and keeps session ids bounded and entry-specific", () => {
    expect(omegaAgentEntryKind.matches(Object.create({ kind: "omega-agent", id: "x", name: "X", create() {} }))).toBe(false);
    expect(omegaAgentSessionId("a", "thread")).not.toBe(omegaAgentSessionId("b", "thread"));
    expect(omegaAgentSessionId("a", "thread")).toMatch(/^[a-z0-9_]{55}$/);
  });
});
