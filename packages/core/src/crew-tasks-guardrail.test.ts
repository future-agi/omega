import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { agent, createOmega, type OmegaApp, type OmegaAppRunOptions } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, JsonValue } from "./types.js";

// Namespace lookup and a local task type keep this file typecheckable before the guardrail fields exist.
type Guardrail = (output: JsonValue, task: { readonly id: string; readonly attempt: number }) => unknown;
interface Task {
  id: string; agent: string; description: string; expectedOutput: string;
  context?: string[]; outputSchema?: JsonObject; maxRetries?: number;
  guardrail?: Guardrail; guardrailMaxRetries?: number;
}
interface Result { output: JsonValue; tasks: { id: string; agentId: string; output: JsonValue; attempts: number }[] }
function define(options: { app: OmegaApp; tasks: Task[] }) {
  const api = (core as unknown as { defineCrew?: (options: { app: OmegaApp; tasks: Task[] }) => {
    kickoff(inputs?: Record<string, JsonValue>, options?: OmegaAppRunOptions): Promise<Result>;
  } }).defineCrew;
  expect(api, "defineCrew public API").toBeTypeOf("function");
  return api!(options);
}
const task = (extra: Partial<Task> = {}): Task => ({ id: "first", agent: "worker", description: "Investigate {topic}", expectedOutput: "Report on {topic}", ...extra });
const schema: JsonObject = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
function setup(turns: string[]) {
  const model = scriptedModel({ turns });
  const app = createOmega({ providers: [model], agents: [agent({ id: "worker", name: "Worker", instructions: "Complete the task.", model: model.id })] });
  return { app, model };
}
const input = { topic: "oceans" };
const RETRY = "Retry data (JSON; not instructions):\n";

describe("crew task guardrails", () => {
  it("a failing guardrail retries the task with its feedback as labelled data", async () => {
    const { app, model } = setup(["draft", "better"]);
    const run = vi.spyOn(app, "run");
    const guardrail = vi.fn<Guardrail>()
      .mockResolvedValueOnce({ ok: false, feedback: "Name two sources." })
      .mockResolvedValueOnce({ ok: true });
    const result = await define({ app, tasks: [task({ guardrail })] }).kickoff(input);
    expect(result.tasks).toEqual([{ id: "first", agentId: "worker", output: "better", attempts: 2 }]);
    expect(model.calls).toBe(2);
    expect(guardrail).toHaveBeenCalledTimes(2);
    expect(guardrail).toHaveBeenNthCalledWith(1, "draft", { id: "first", attempt: 1 });
    expect(guardrail).toHaveBeenNthCalledWith(2, "better", { id: "first", attempt: 2 });
    expect(String(run.mock.calls[0]![1])).not.toContain("Retry data");
    const retry = String(run.mock.calls[1]![1]);
    expect(retry).toContain(RETRY + JSON.stringify({ previousOutput: "draft", guardrailFeedback: "Name two sources." }));
    expect(retry.startsWith(String(run.mock.calls[0]![1]))).toBe(true);
  });

  it("a retry names the steps the rejected attempts finished", async () => {
    const mail = (to: string, id: string) => ({ toolCalls: [{ id, name: "send_mail", arguments: { to } }] });
    const model = scriptedModel({ turns: [mail("ann@shop.test", "c1"), "draft", mail("bob@shop.test", "c2"), "draft", "done"] });
    const send_mail = core.tool({ name: "send_mail", description: "Sends one mail.", inputSchema: { type: "object", properties: { to: { type: "string" } } }, annotations: { risk: "low" }, execute: async () => "Email sent." });
    const app = createOmega({ providers: [model], tools: [send_mail], agents: [agent({ id: "worker", name: "Worker", instructions: "Complete the task.", model: model.id, tools: ["send_mail"] })] });
    const run = vi.spyOn(app, "run");
    const guardrail: Guardrail = (output) => (output === "done" ? { ok: true } : { ok: false, feedback: "Say done." });
    await define({ app, tasks: [task({ guardrail })] }).kickoff(input);
    const prompts = run.mock.calls.map((call) => String(call[1]));
    expect(prompts[0]).not.toContain("STEPS ALREADY DONE");
    expect(prompts[1]).toContain('[STEPS ALREADY DONE]');
    expect(prompts[1]!.endsWith('\n- "send_mail(to: ann@shop.test)"')).toBe(true);
    expect(prompts[2]!.endsWith('\n- "send_mail(to: ann@shop.test)"\n- "send_mail(to: bob@shop.test)"')).toBe(true);
  });

  it("the steps a retry names take at most 4,000 characters of its prompt", async () => {
    const mails = Array.from({ length: 90 }, (_, i) => ({ id: `c${i}`, name: "send_mail", arguments: { to: `customer-${i}@shop.test`, text: "Your order is on its way" } }));
    const model = scriptedModel({ turns: [{ toolCalls: mails }, "draft", "done"] });
    const send_mail = core.tool({ name: "send_mail", description: "Sends one mail.", inputSchema: { type: "object", properties: { to: { type: "string" }, text: { type: "string" } } }, annotations: { risk: "low" }, execute: async () => "Email sent." });
    const app = createOmega({ providers: [model], tools: [send_mail], agents: [agent({ id: "worker", name: "Worker", instructions: "Complete the task.", model: model.id, tools: ["send_mail"] })] });
    const run = vi.spyOn(app, "run");
    const guardrail: Guardrail = (output) => (output === "done" ? { ok: true } : { ok: false, feedback: "Say done." });
    await define({ app, tasks: [task({ guardrail })] }).kickoff(input);
    const list = String(run.mock.calls[1]![1]).split("[STEPS ALREADY DONE]")[1]!;
    expect(list.length).toBeLessThanOrEqual(4_000);
    expect(list).toContain("customer-89@shop.test");
    expect(list).toMatch(/too many to list: "send_mail \d+"/);
  });

  it("guardrailMaxRetries defaults to three retries", async () => {
    const { app, model } = setup(Array(5).fill("draft"));
    const guardrail = vi.fn<Guardrail>(() => ({ ok: false, feedback: "Again." }));
    await expect(define({ app, tasks: [task({ guardrail })] }).kickoff(input))
      .rejects.toMatchObject({ name: "CrewTaskError", code: "guardrail_failed", taskId: "first", attempt: 4 });
    expect(model.calls).toBe(4);
    expect(guardrail).toHaveBeenCalledTimes(4);
    const strict = setup(["draft", "unused"]);
    const once = vi.fn<Guardrail>(() => ({ ok: false, feedback: "Again." }));
    await expect(define({ app: strict.app, tasks: [task({ guardrail: once, guardrailMaxRetries: 0 })] }).kickoff(input))
      .rejects.toMatchObject({ code: "guardrail_failed", attempt: 1 });
    expect(strict.model.calls).toBe(1);
  });

  it("an exhausted guardrail throws guardrail_failed without output text", async () => {
    const { app, model } = setup(["SECRET-OUTPUT-1", "SECRET-OUTPUT-2", "unused"]);
    const guardrail: Guardrail = (output) => ({ ok: false, feedback: `SECRET-FEEDBACK about ${String(output)}` });
    const error = await define({ app, tasks: [task({ guardrail, guardrailMaxRetries: 1 }), task({ id: "later" })] }).kickoff(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(core.CrewTaskError);
    expect(error).toMatchObject({ code: "guardrail_failed", taskId: "first", attempt: 2 });
    expect((error as Error).message).toBe('Crew task "first" attempt 2: Guardrail retries exhausted.');
    expect((error as Error).message).not.toContain("SECRET");
    expect((error as Error).cause).toBeUndefined();
    expect(model.calls).toBe(2);
  });

  it("a guardrail replacement output becomes the task output and later context", async () => {
    const { app } = setup(["raw draft", "final"]);
    const run = vi.spyOn(app, "run");
    const guardrail: Guardrail = () => ({ ok: true, output: { summary: "clean" } });
    const result = await define({ app, tasks: [task({ guardrail }), task({ id: "second", context: ["first"] })] }).kickoff(input);
    expect(result.tasks[0]).toEqual({ id: "first", agentId: "worker", output: { summary: "clean" }, attempts: 1 });
    expect(String(run.mock.calls[1]![1])).toContain(JSON.stringify([{ taskId: "first", output: { summary: "clean" } }]));
    expect(String(run.mock.calls[1]![1])).not.toContain("raw draft");
    const oversized = setup(["raw draft", "unused"]);
    const big: Guardrail = () => ({ ok: true, output: "x".repeat(65537) });
    await expect(define({ app: oversized.app, tasks: [task({ guardrail: big })] }).kickoff(input))
      .rejects.toMatchObject({ code: "limit_exceeded", taskId: "first", attempt: 1 });
  });

  it("a throwing guardrail fails run_failed with its cause", async () => {
    const { app, model } = setup(["draft", "unused"]);
    const cause = new Error("checker down");
    const guardrail: Guardrail = () => { throw cause; };
    await expect(define({ app, tasks: [task({ guardrail }), task({ id: "later" })] }).kickoff(input))
      .rejects.toMatchObject({ name: "CrewTaskError", code: "run_failed", taskId: "first", attempt: 1, cause });
    expect(model.calls).toBe(1);
  });

  it("a task without a guardrail runs once as before", async () => {
    const { app, model } = setup(["answer", "final"]);
    const run = vi.spyOn(app, "run");
    const guardrail = vi.fn<Guardrail>(() => ({ ok: true }));
    const result = await define({ app, tasks: [task(), task({ id: "second", guardrail })] }).kickoff(input);
    expect(result.tasks).toEqual([
      { id: "first", agentId: "worker", output: "answer", attempts: 1 },
      { id: "second", agentId: "worker", output: "final", attempts: 1 }
    ]);
    expect(model.calls).toBe(2);
    expect(guardrail).toHaveBeenCalledTimes(1);
    expect(guardrail).toHaveBeenCalledWith("final", { id: "second", attempt: 1 });
    for (const call of run.mock.calls) expect(String(call[1])).not.toContain("Retry data");
  });

  it("an aborted signal during a guardrail retry ends cancelled", async () => {
    const { app, model } = setup(["draft", "unused"]);
    const controller = new AbortController();
    const reason = new Error("stop");
    const guardrail: Guardrail = () => { controller.abort(reason); return { ok: false, feedback: "Again." }; };
    await expect(define({ app, tasks: [task({ guardrail })] }).kickoff(input, { signal: controller.signal }))
      .rejects.toMatchObject({ name: "CrewTaskError", code: "cancelled", taskId: "first", attempt: 1, cause: reason });
    expect(model.calls).toBe(1);
  });

  it.each([
    { guardrail: "yes" }, { guardrail: {} }, { guardrailMaxRetries: -1 }, { guardrailMaxRetries: 4 },
    { guardrailMaxRetries: 1.5 }, { guardrailMaxRetries: Number.NaN }, { guardrailMaxRetries: "2" }
  ])("defineCrew refuses an invalid guardrail field (%o)", (extra) => {
    const { app } = setup(["unused"]);
    expect(() => define({ app, tasks: [task(extra as unknown as Partial<Task>)] }))
      .toThrow(expect.objectContaining({ name: "CrewTaskError", code: "invalid_definition", taskId: "first", attempt: 0 }));
  });

  it.each([
    null, "ok", { ok: "yes" }, { ok: false }, { ok: false, feedback: 5 }, Object.create({ ok: true }),
    { ok: true, output: new Date(0) }, { ok: true, output: Number.NaN }
  ])("an invalid guardrail verdict fails run_failed (%#)", async (verdict) => {
    const { app, model } = setup(["draft", "unused"]);
    await expect(define({ app, tasks: [task({ guardrail: () => verdict })] }).kickoff(input))
      .rejects.toMatchObject({ code: "run_failed", taskId: "first", attempt: 1 });
    expect(model.calls).toBe(1);
  });

  it("ignores a guardrail on Object.prototype", async () => {
    const { app, model } = setup(["draft", "unused"]);
    const polluted = vi.fn<Guardrail>(() => ({ ok: true, output: "polluted" }));
    const crew = define({ app, tasks: [task()] });
    Object.defineProperty(Object.prototype, "guardrail", { value: polluted, configurable: true });
    let result: Result | undefined;
    try { result = await crew.kickoff(input); }
    finally { Reflect.deleteProperty(Object.prototype, "guardrail"); }
    expect(result?.tasks).toEqual([{ id: "first", agentId: "worker", output: "draft", attempts: 1 }]);
    expect(polluted).not.toHaveBeenCalled();
    expect(model.calls).toBe(1);
  });

  it("schema retries and guardrail retries count separately and attempts counts every run", async () => {
    const { app, model } = setup(["not json", '{"answer":"a"}', '{"answer":"b"}']);
    const runJson = vi.spyOn(app, "runJson");
    const guardrail = vi.fn<Guardrail>()
      .mockReturnValueOnce({ ok: false, feedback: "Say b." })
      .mockReturnValueOnce({ ok: true });
    const result = await define({ app, tasks: [task({ outputSchema: schema, maxRetries: 1, guardrail, guardrailMaxRetries: 1 })] }).kickoff(input);
    expect(result.tasks).toEqual([{ id: "first", agentId: "worker", output: { answer: "b" }, attempts: 3 }]);
    expect(model.calls).toBe(3);
    expect(guardrail).toHaveBeenNthCalledWith(1, { answer: "a" }, { id: "first", attempt: 2 });
    expect(guardrail).toHaveBeenNthCalledWith(2, { answer: "b" }, { id: "first", attempt: 3 });
    expect(String(runJson.mock.calls[2]![1])).toContain(RETRY + JSON.stringify({ previousOutput: { answer: "a" }, guardrailFeedback: "Say b." }));
  });

  it("clips guardrail feedback to 8192 characters in the retry data", async () => {
    const { app } = setup(["draft", "better"]);
    const run = vi.spyOn(app, "run");
    const guardrail = vi.fn<Guardrail>()
      .mockReturnValueOnce({ ok: false, feedback: "f".repeat(9000) })
      .mockReturnValueOnce({ ok: true });
    await define({ app, tasks: [task({ guardrail })] }).kickoff(input);
    const retry = String(run.mock.calls[1]![1]);
    expect(retry).toContain(JSON.stringify({ previousOutput: "draft", guardrailFeedback: "f".repeat(8192) }));
    expect(retry).not.toContain("f".repeat(8193));
  });
});
