// A failed step or run reaches the LangGraph mount's stream frames as a fixed message and a class name from a fixed list, never as raw error text.
import { describe, expect, it } from "vitest";
import { LANGGRAPH_ERROR_CLASSES, createLangGraphFrameTranslator } from "./mounts/langgraph/translate.js";

const ctx = { runId: "run-1", threadId: "thr-1" };
const frame = (event: string, data: unknown) => createLangGraphFrameTranslator(ctx)(event, JSON.stringify({ mode: event, ns: [], data }), undefined);
const body = (text: string): any => JSON.parse(/\ndata: (.*)\n\n$/.exec(text)![1]!);
const failed = (error: unknown) => ({ nodeId: "n", phase: "failed", superstep: 2, attempt: 1, status: "failed", ...(error === undefined ? {} : { error }) });
const SECRET = "sk-live-0123456789abcdefSECRET";
const PATH = "/home/alice/app/secrets/key.pem";

describe("a failed step on the wire", () => {
  it.each([[`connect failed with token ${SECRET}`], [`ENOENT: no such file or directory, open '${PATH}'`], [`Error: bad ${SECRET} at ${PATH}:12`]])(
    "sends only the fixed text for a task frame whose error is %s", (raw) => {
      const task = body(frame("tasks", failed(raw)));
      expect(task).toEqual({ id: "run-1:2:n:1", name: "n", error: expect.any(String), message: "The run failed.", interrupts: [], result: [] });
      expect(JSON.stringify(task)).not.toContain(SECRET);
      expect(JSON.stringify(task)).not.toContain(PATH);
      expect(["RunError", ...LANGGRAPH_ERROR_CLASSES]).toContain(task.error);
    });

  it.each([[`connect failed with token ${SECRET}`], [`ENOENT: no such file or directory, open '${PATH}'`]])(
    "sends only the fixed text for a debug task_result whose error is %s", (raw) => {
      const result = body(frame("debug", { type: "task_result", ...failed(raw), event: { kind: "workflow.step.failed", timestamp: "2026-01-01T00:00:00.000Z" } }));
      expect(result.payload).toEqual({ id: "run-1:2:n:1", name: "n", error: "RunError", message: "The run failed.", interrupts: [], result: [] });
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(JSON.stringify(result)).not.toContain(PATH);
    });

  it("keeps an allowlisted class name and turns an unknown one into RunError", () => {
    expect(body(frame("tasks", failed("TypeError: x is not a function"))).error).toBe("TypeError");
    expect(body(frame("tasks", failed("TenantSecretError: boom"))).error).toBe("RunError");
    expect(body(frame("tasks", failed(`${SECRET}: boom`))).error).toBe("RunError");
    expect(body(frame("tasks", failed(undefined)))).toMatchObject({ error: "RunError", message: "The run failed." });
  });

  it("leaves a finished step's error null", () => {
    expect(body(frame("tasks", { nodeId: "n", phase: "finished", superstep: 2, attempt: 1, status: "succeeded", output: 1 })).error).toBeNull();
  });

  it("sends the fixed text for a failed run and a failed stream", () => {
    const translate = createLangGraphFrameTranslator(ctx);
    expect(translate("studio.end", JSON.stringify({ status: "failed", error: SECRET }), undefined)).toBe(
      'event: error\ndata: {"error":"RunError","message":"The run failed."}\n\n');
    expect(translate("studio.error", JSON.stringify({ message: PATH }), undefined)).not.toContain(PATH);
  });
});
