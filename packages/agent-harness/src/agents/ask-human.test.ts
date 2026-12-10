import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { readOmegaAgentSession } from "./session-read.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentInput, OmegaAgentRunResult } from "./types.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));

async function collect(stream: AsyncIterable<OmegaAgentEvent>): Promise<{ events: OmegaAgentEvent[]; result: OmegaAgentRunResult }> {
  const events: OmegaAgentEvent[] = [];
  for await (const event of stream) events.push(event);
  const last = events.at(-1);
  if (last?.type !== "finish") throw new Error("no finish event");
  return { events, result: last.result };
}

const SECRET = "answer-marker-7f3c91";
const received: unknown[] = [];
const REGION = {
  name: "region",
  description: "Ask a person which region to report on.",
  question: "Which region should the report cover?",
  answerSchema: { type: "object", properties: { region: { type: "string", enum: ["east", "west"] }, note: { type: "string", maxLength: 200 } }, required: ["region"], additionalProperties: false },
  run: (answer: unknown) => { received.push(answer); return "answer recorded"; }
};
// The `ask` option and the `answers` resume field are the new public surface; these helpers keep the file compiling before it exists.
const options = (root: string, extra: Record<string, unknown> = {}, ask: unknown = [REGION]) =>
  ({ workspaceRoot: root, durableApprovals: true, maxModelCalls: 6, ...(ask === undefined ? {} : { ask }), ...extra }) as unknown as CreateOmegaAgentOptions;
const resume = (approvalId: string, decisions: Record<string, boolean>, answers?: Record<string, unknown>, sessionId = "s1") =>
  ({ sessionId, resume: { approvalId, decisions, ...(answers ? { answers } : {}) } }) as unknown as OmegaAgentInput;

async function suspendOnAsk(root: string, calls = [call("a1", "omega_ask_region", {})]) {
  const first = scriptedModel({ turns: [{ toolCalls: calls }, "never reached"] });
  const a = await createOmegaAgent({ ...options(root), provider: first });
  const out = await collect(a.stream({ task: "Report on a region.", sessionId: "s1" }));
  await a.close();
  expect(out.result.status).toBe("suspended");
  return out;
}
const allFiles = async (dir: string): Promise<string> => {
  const parts: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) parts.push(await readFile(path.join(entry.parentPath, entry.name), "utf8"));
  }
  return parts.join("\n");
};

describe("a tool asks a person a typed question (durable)", () => {
  it("suspends at the ask with its question and schema; a fresh handle resumes with a valid answer the tool receives", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const { result } = await suspendOnAsk(root);
    expect(result.status).toBe("suspended");
    const pending = result.pendingApproval!;
    expect(pending.requests).toHaveLength(1);
    expect(pending.requests[0]).toMatchObject({ callId: "a1", toolName: "omega_ask_region", ask: { question: REGION.question, schema: REGION.answerSchema } });
    expect(received).toEqual([]);

    const second = functionModel({ id: "scripted", respond: (request) => `tool said: ${toolText(request, "a1")}` });
    const b = await createOmegaAgent({ ...options(root), provider: second });
    const resumed = await collect(b.stream(resume(pending.approvalId, {}, { a1: { region: "west" } })));
    expect(resumed.result.status).toBe("completed");
    expect(received).toEqual([{ region: "west" }]);
    expect(resumed.result.output).toContain("answer recorded");
    expect(second.requests).toHaveLength(1);
    expect(resumed.result.session?.execution).toBe("idle");
    await b.close();
  });

  it("refuses a schema-invalid answer value-free and the run stays suspended for a valid one", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const pending = (await suspendOnAsk(root)).result.pendingApproval!;
    const b = await createOmegaAgent({ ...options(root), provider: functionModel({ id: "scripted", respond: () => "done" }) });
    const before = (await readOmegaAgentSession(root, "s1"))?.revision;
    let message = "";
    await b.run(resume(pending.approvalId, {}, { a1: { region: `${SECRET}-north` } })).catch((error: unknown) => {
      expect(error).toMatchObject({ code: "not_suspended" });
      message = String((error as Error).message);
    });
    expect(message).not.toBe("");
    expect(message).not.toContain(SECRET);
    expect(received).toEqual([]);
    const snapshot = await readOmegaAgentSession(root, "s1");
    expect(snapshot?.execution).toBe("suspended");
    expect(snapshot?.revision).toBe(before);
    const ok = await b.run(resume(pending.approvalId, {}, { a1: { region: "east", note: "ok" } }));
    expect(ok.status).toBe("completed");
    expect(received).toEqual([{ region: "east", note: "ok" }]);
    await b.close();
  });

  it("refuses an answer above 64 KiB, and a missing answer, without running anything", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const pending = (await suspendOnAsk(root)).result.pendingApproval!;
    const b = await createOmegaAgent({ ...options(root), provider: functionModel({ id: "scripted", respond: () => "done" }) });
    await expect(b.run(resume(pending.approvalId, {}, { a1: { region: "east", note: "x".repeat(70_000) } }))).rejects.toMatchObject({ code: "not_suspended" });
    await expect(b.run(resume(pending.approvalId, {}, {}))).rejects.toMatchObject({ code: "not_suspended" });
    await expect(b.run(resume(pending.approvalId, { a1: true }))).rejects.toMatchObject({ code: "not_suspended" });
    expect(received).toEqual([]);
    expect((await readOmegaAgentSession(root, "s1"))?.execution).toBe("suspended");
    await b.close();
  });

  it("refuses an unknown call id, another suspension's id and an already answered decision", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const pending = (await suspendOnAsk(root)).result.pendingApproval!;
    const b = await createOmegaAgent({ ...options(root), provider: functionModel({ id: "scripted", respond: () => "done" }) });
    await expect(b.run(resume(pending.approvalId, {}, { zz: { region: "east" } }))).rejects.toMatchObject({ code: "not_suspended" });
    await expect(b.run(resume(pending.approvalId, {}, { a1: { region: "east" }, zz: { region: "east" } }))).rejects.toMatchObject({ code: "not_suspended" });
    await expect(b.run(resume("appr_other", {}, { a1: { region: "east" } }))).rejects.toMatchObject({ code: "not_suspended" });
    expect(received).toEqual([]);
    expect((await b.run(resume(pending.approvalId, {}, { a1: { region: "east" } }))).status).toBe("completed");
    await expect(b.run(resume(pending.approvalId, {}, { a1: { region: "west" } }))).rejects.toMatchObject({ code: "not_suspended" });
    expect(received).toEqual([{ region: "east" }]);
    await b.close();
  });

  it("keeps the answer out of events, errors, the decision record and the session files", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const suspended = await suspendOnAsk(root);
    const pending = suspended.result.pendingApproval!;
    const b = await createOmegaAgent({ ...options(root), provider: functionModel({ id: "scripted", respond: () => "done" }) });
    const resumed = await collect(b.stream(resume(pending.approvalId, {}, { a1: { region: "east", note: SECRET } })));
    expect(received).toEqual([{ region: "east", note: SECRET }]);
    expect(JSON.stringify(resumed.events)).not.toContain(SECRET);
    expect(JSON.stringify(resumed.result.traceEvents)).not.toContain(SECRET);
    expect(JSON.stringify(suspended.events)).not.toContain(SECRET);
    expect(await allFiles(sessionPaths(root, "s1").dir)).not.toContain(SECRET);
    await b.close();
  });

  it("is opt-in: a handle without `ask` behaves as before, and an ask needs durableApprovals", async () => {
    const root = await workspace(dirs);
    const plain = scriptedModel({ turns: [{ toolCalls: [call("w1", "file_write", { path: "out/a.txt", content: "A" })] }, "never reached"] });
    const a = await createOmegaAgent({ ...options(root, {}, undefined), provider: plain });
    const out = await collect(a.stream({ task: "Write.", sessionId: "plain" }));
    const request = out.result.pendingApproval!.requests[0]!;
    expect(request).toMatchObject({ callId: "w1", toolName: "file_write" });
    expect(request).not.toHaveProperty("ask");
    await a.close();
    await expect(createOmegaAgent({ ...options(root, { durableApprovals: false }), provider: scriptedModel({ turns: ["x"] }) })).rejects.toThrow(/durableApprovals/);
  });

  it("never offers an ask to the approval callback: it suspends, and the callback still decides the writes of the same turn", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const seen: string[] = [];
    const turn = [call("a1", "omega_ask_region", {}), call("w1", "file_write", { path: "out/a.txt", content: "A" })];
    const first = scriptedModel({ turns: [{ toolCalls: turn }, "never reached"] });
    const approval = async (request: { toolName: string }) => { seen.push(request.toolName); return "suspend" as const; };
    const a = await createOmegaAgent({ ...options(root, { approval }), provider: first });
    const out = await collect(a.stream({ task: "Report and write.", sessionId: "s1" }));
    await a.close();
    expect(out.result.status).toBe("suspended");
    expect(seen).not.toContain("omega_ask_region");
    const pending = out.result.pendingApproval!;
    expect(pending.requests.map((r) => r.callId).sort()).toEqual(["a1", "w1"]);
    expect(pending.requests.find((r) => r.callId === "w1")).not.toHaveProperty("ask");

    const b = await createOmegaAgent({ ...options(root), provider: functionModel({ id: "scripted", respond: () => "done" }) });
    // The write is a boolean decision; the ask is answered, never decided.
    await expect(b.run(resume(pending.approvalId, { w1: true, a1: true }, { a1: { region: "east" } }))).rejects.toMatchObject({ code: "not_suspended" });
    await expect(b.run(resume(pending.approvalId, { w1: true }))).rejects.toMatchObject({ code: "not_suspended" });
    const done = await b.run(resume(pending.approvalId, { w1: true }, { a1: { region: "east" } }));
    expect(done.status).toBe("completed");
    expect(received).toEqual([{ region: "east" }]);
    expect(await readFile(path.join(root, "out/a.txt"), "utf8")).toBe("A");
    await b.close();
  });

  it("matches each answer to its own call when one turn asks the same question twice", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const pending = (await suspendOnAsk(root, [call("a1", "omega_ask_region", {}), call("a2", "omega_ask_region", {})])).result.pendingApproval!;
    expect(pending.requests.map((r) => r.callId)).toEqual(["a1", "a2"]);
    const b = await createOmegaAgent({ ...options(root, {}, [{ ...REGION, run: (answer: unknown) => { received.push(answer); return `got ${(answer as { region: string }).region}`; } }]),
      provider: functionModel({ id: "scripted", respond: (request) => `${toolText(request, "a1")} | ${toolText(request, "a2")}` }) });
    const done = await b.run(resume(pending.approvalId, {}, { a1: { region: "east" }, a2: { region: "west" } }));
    expect(done.status).toBe("completed");
    expect(received).toEqual([{ region: "east" }, { region: "west" }]);
    expect(done.output).toBe(`"got east" | "got west"`);
    await b.close();
  });

  it("pins the ask configuration: a handle with a different question cannot resume the suspension", async () => {
    const root = await workspace(dirs);
    const pending = (await suspendOnAsk(root)).result.pendingApproval!;
    const other = await createOmegaAgent({ ...options(root, {}, [{ ...REGION, question: "A different question?" }]), provider: functionModel({ id: "scripted", respond: () => "done" }) });
    await expect(other.run(resume(pending.approvalId, {}, { a1: { region: "east" } }))).rejects.toBeDefined();
    expect((await readOmegaAgentSession(root, "s1"))?.execution).toBe("suspended");
    await other.close();
  });

  it("ignores a callId the model puts in its own arguments: each call takes only its own answer", async () => {
    received.length = 0;
    const root = await workspace(dirs);
    const pending = (await suspendOnAsk(root, [call("a1", "omega_ask_region", {}), call("a2", "omega_ask_region", { callId: "a1" })])).result.pendingApproval!;
    expect(pending.requests.map((r) => r.callId)).toEqual(["a1", "a2"]);
    const b = await createOmegaAgent({ ...options(root, {}, [{ ...REGION, run: (answer: unknown) => { received.push(answer); return `got ${(answer as { region: string }).region}`; } }]),
      provider: functionModel({ id: "scripted", respond: (request) => `${toolText(request, "a1")} | ${toolText(request, "a2")}` }) });
    const done = await b.run(resume(pending.approvalId, {}, { a1: { region: "east" }, a2: { region: "west" } }));
    expect(done.status).toBe("completed");
    // The tool receives the runtime's own call id, so the planted "a1" does not take the first call's answer.
    expect(received).toEqual([{ region: "east" }, { region: "west" }]);
    expect(done.output).toBe(`"got east" | "got west"`);
    await b.close();
  });
});
