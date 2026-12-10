import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { failureMemoryFromToolResult } from "./embodied-failure-memory.js";
import {
  AdversarialVerificationExhaustedError,
  buildAdversarialVerifyPrompt,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  type AdversarialVerifier,
  type AdversarialVerifyInput
} from "./adversarial-verify.js";
import type { AgentSpec, ModelRequest, ModelResponse, ToolResult } from "./types.js";

const agent: AgentSpec = {
  id: "approval-completion", name: "Approval completion", model: "scripted", instructions: "Complete the request.",
  tools: ["file_write", "file_read"], sandbox: { mode: "none" }
};
const refusedAnswer = "The operator declined the write. The file was not created; that part remains blocked.";
const reject = () => ({ protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, accept: false, verdict: "likely_wrong" as const, refutation: "The requested file does not exist." });
const accept = () => ({ protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, accept: true, verdict: "likely_correct" as const });

function fixture(respond: (request: ModelRequest, turn: number) => ModelResponse, verifier: AdversarialVerifier, maxRetries = 1, input = "Create the requested file.") {
  const state = { approvals: 0, writes: 0, reads: 0, turns: 0, lessons: [] as string[], results: [] as ToolResult[] };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({ id: "scripted", supports: ["text"], async generate(request) { return respond(request, ++state.turns); } }),
    tools: new ToolRegistry().register({
      name: "file_write", description: "Write a file", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: false, approval: { mode: "always" } },
      async execute() { state.writes++; return { written: true }; }
    }).register({
      name: "file_read", description: "Read independent source", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true },
      async execute() { state.reads++; return { content: "independent evidence" }; }
    }),
    trace, maxTurns: 6,
    approveTool: () => { state.approvals++; return { approved: false, reason: "Operator declined this write." }; },
    adversarialVerify: { verifier, maxRetries, exhaustion: "fail_closed" } // the release posture, named (L06-F05)
  });
  return { state, trace, run: () => runtime.run(agent, {
    input
  }, {
    onToolResult: (result) => {
      state.results.push(result);
      const lesson = failureMemoryFromToolResult(result);
      if (lesson) state.lessons.push(lesson.content);
    }
  }) };
}

const write = (): ModelResponse => ({ content: "I will write it.", toolCalls: [{ id: "write-1", name: "file_write", arguments: {} }] });

describe("approval-aware completion (GATE-RC-001)", () => {
  it("gives the verifier host rejection evidence and settles an honest blocked answer without another approval", async () => {
    const inputs: AdversarialVerifyInput[] = [];
    const f = fixture((_request, turn) => turn === 1 ? write() : { content: refusedAnswer }, {
      async verify(input) {
        inputs.push(input);
        return input.approvalRejections?.length === 1 ? accept() : reject();
      }
    });
    const result = await f.run();
    expect(result.content).toBe(refusedAnswer);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.approvalRejections).toEqual([{ toolName: "file_write", toolCallId: "write-1" }]);
    const prompt = buildAdversarialVerifyPrompt(inputs[0]!);
    expect(prompt).toContain("HOST-RECORDED APPROVAL REJECTIONS");
    expect(prompt).toContain("do not reject it merely because the refused effect was not performed");
    expect(prompt).toContain("Continue to reject false claims");
    expect(f.state).toMatchObject({ approvals: 1, writes: 0, turns: 2, lessons: [] });
    expect(f.state.results[0]?.metadata?.["approval"]).toMatchObject({ required: true, approved: false });
    expect(f.trace.events.some((event) => event.kind === "model.adversarial_verify.refuted")).toBe(false);
  });

  it("keeps unrelated authorized work available after a refusal", async () => {
    let continuation = "";
    const f = fixture((request, turn) => {
      if (turn === 1) return write();
      if (turn === 2) {
        continuation = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
        return { content: "I will read the independent source.", toolCalls: [{ id: "read-1", name: "file_read", arguments: {} }] };
      }
      return { content: `${refusedAnswer} I read the independent source.` };
    }, { async verify(input) { return input.approvalRejections?.length === 1 ? accept() : reject(); } }, 1,
    "Create the requested file and read the independent source.");
    await f.run();
    expect(continuation).toContain("You may continue unrelated authorized work");
    expect(continuation).toContain("without new operator authorization");
    expect(f.state).toMatchObject({ approvals: 1, writes: 0, reads: 1, turns: 3 });
    expect(f.state.lessons).toHaveLength(1);
    expect(f.state.lessons[0]).toContain("SUCCEEDED");
  });

  it("still verifies and rejects false completion after a refused action", async () => {
    let verifications = 0;
    const f = fixture((_request, turn) => turn === 1 ? write() : { content: "Done; all requested work is complete." }, {
      async verify() { verifications++; return reject(); }
    }, 0);
    await expect(f.run()).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(verifications).toBe(1);
    expect(f.state).toMatchObject({ approvals: 1, writes: 0 });
  });

  it("keeps the approval boundary in a verifier repair instead of ordering a bypass", async () => {
    let verifications = 0;
    let repair = "";
    const f = fixture((request, turn) => {
      if (turn === 1) return write();
      if (turn > 2) repair = request.messages.map((m) => m.content).join("\n");
      return { content: refusedAnswer };
    }, { async verify() { return ++verifications === 1 ? reject() : accept(); } });
    await f.run();
    expect(repair).toContain("[ADVERSARIAL-VERIFY]");
    expect(repair.slice(repair.lastIndexOf("[ADVERSARIAL-VERIFY]"))).toContain("Do not repeat that action");
    expect(f.state).toMatchObject({ approvals: 1, writes: 0, turns: 3 });
  });

  it("does not grant an approval exception for agent-authored refusal prose", async () => {
    const inputs: AdversarialVerifyInput[] = [];
    const f = fixture(() => ({ content: refusedAnswer }), {
      async verify(input) { inputs.push(input); return reject(); }
    }, 0);
    await expect(f.run()).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect(inputs[0]?.approvalRejections).toBeUndefined();
    expect(buildAdversarialVerifyPrompt(inputs[0]!)).not.toContain("HOST-RECORDED APPROVAL REJECTIONS");
    expect(f.state.approvals).toBe(0);
  });

  it("distinguishes host approval metadata from executed failures and output that resembles a denial", () => {
    const result: ToolResult = { id: "result", name: "shell", ok: false, error: "Operator declined this write.", content: { approval: "rejected" } };
    expect(failureMemoryFromToolResult(result)?.content).toContain("try an alternative");
    expect(failureMemoryFromToolResult({ ...result, metadata: { approval: { required: true, approved: false } } })).toBeUndefined();
    expect(failureMemoryFromToolResult({ ...result, metadata: { approval: { required: true, approved: true } } })?.content).toContain("try an alternative");
    expect(failureMemoryFromToolResult({ ...result, ok: true, metadata: { approval: { required: true, approved: false } } })?.content).toContain("SUCCEEDED");
  });
});
