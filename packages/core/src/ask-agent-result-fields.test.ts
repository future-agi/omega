// The structured fields the ask tools put on their results, so a person-facing view reads an ask's outcome without
// parsing its message: `open: true` on the result of a wait that ended while the asked agent works on (the ask stays open
// for collect), none on a run stopped at maxRunMs, and `asks: { sent, limit }`, the asks sent for this request after
// this ask and askAgents.maxPerRun. Deterministic: the ask tools over an in-process directory. The agents are invented.
import { describe, expect, it } from "vitest";
import {
  createAskAgentTools,
  type AskAgentDirectory,
  type AskAgentTarget,
  type AskAgentToolOptions,
  type JsonObject,
  type ToolExecutionContext
} from "./index.js";

/** The ask tools over `targets`, called directly with a context of the agent Concierge. */
function bench(targets: readonly AskAgentTarget[], options: Partial<Omit<AskAgentToolOptions, "directory">> = {}, delays: Record<string, number> = {}) {
  const directory: AskAgentDirectory = {
    resolve: (ref) => targets.filter((target) => target.id === ref || target.name === ref),
    run: async (asked) => {
      const delay = delays[asked.id];
      if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
      return { status: "done", answer: `${asked.name} answers.`, runId: `run_${asked.id}`, traceId: `trace_${asked.id}` };
    }
  };
  const [ask] = createAskAgentTools({ directory, ...options } as AskAgentToolOptions);
  const context = (runId: string): ToolExecutionContext =>
    ({ agent: { id: "concierge", name: "Concierge" }, runId, traceId: `trace_${runId}`, sessionId: "outcome-session" }) as unknown as ToolExecutionContext;
  const runId = `run_outcome_${Math.random().toString(36).slice(2, 10)}`;
  const send = async (agentRef: string, extra: JsonObject = {}): Promise<JsonObject> =>
    JSON.parse(JSON.stringify(await ask!.execute({ agent: agentRef, request: "What do you know?", ...extra }, context(runId)))) as JsonObject;
  return { send };
}

describe("ask results carry their outcome as structured fields", () => {
  const desk = { id: "travel-desk", name: "Travel Desk" };
  const closed = { id: "payroll", name: "Payroll", askPolicy: { from: "none" } } as unknown as AskAgentTarget;

  it("an answer carries the count of asks sent for this request, and the limit", async () => {
    const lab = bench([desk], { limits: { maxPerRun: 2 } });
    expect(await lab.send("travel-desk")).toMatchObject({ status: "done", asks: { sent: 1, limit: 2 } });
    expect(await lab.send("travel-desk")).toMatchObject({ status: "done", asks: { sent: 2, limit: 2 } });
  });

  it("an ask past the limit carries the count it stopped at", async () => {
    const lab = bench([desk], { limits: { maxPerRun: 1 } });
    await lab.send("travel-desk");
    const limited = await lab.send("travel-desk");
    expect(limited).toMatchObject({ status: "not_sent", code: "ask_run_limit", asks: { sent: 1, limit: 1 } });
  });

  it("a refusal by the target carries the count, which the refusal did not change", async () => {
    const lab = bench([desk, closed], { limits: { maxPerRun: 2 } });
    await lab.send("travel-desk");
    expect(await lab.send("payroll")).toMatchObject({ status: "refused", code: "ask_refused_by_target", asks: { sent: 1, limit: 2 } });
  });

  it("a wait that ended carries open: true and the count; the ask stays open for collect", async () => {
    const lab = bench([desk], { limits: { timeoutMs: 30, maxPerRun: 2 } }, { "travel-desk": 300 });
    const waited = await lab.send("travel-desk");
    expect(waited).toMatchObject({ status: "timed_out", code: "ask_timeout", open: true, asks: { sent: 1, limit: 2 } });
  });

  it("a handle carries the count", async () => {
    const lab = bench([desk], { limits: { maxPerRun: 3 } });
    expect(await lab.send("travel-desk", { wait: "handle" })).toMatchObject({ status: "running", asks: { sent: 1, limit: 3 } });
  });
});
