import { describe, expect, it } from "vitest";
import { createScheduleTaskTool } from "./schedule-tool.js";
import type { ScheduledTask, ScheduleTrigger } from "./scheduler.js";

const T0 = 1_000_000;

function harness() {
  const calls: Array<{ prompt: string; trigger: ScheduleTrigger }> = [];
  const schedule = (spec: { prompt: string; trigger: ScheduleTrigger }): ScheduledTask => {
    calls.push(spec);
    return { id: "sch_t", prompt: spec.prompt, trigger: spec.trigger, status: "pending", createdAt: T0, fireCount: 0 };
  };
  return { calls, tool: createScheduleTaskTool(schedule, () => T0) };
}

const ctx = {} as never; // execute here doesn't touch the context

describe("createScheduleTaskTool", () => {
  it("is GOVERNED: annotated readOnly:false + risk:high + approval so the gate prompts (it's agent-callable)", () => {
    const { tool } = harness();
    expect(tool.name).toBe("schedule_task");
    expect(tool.annotations?.readOnly).toBe(false);
    expect(tool.annotations?.risk).toBe("high");
    expect(tool.annotations?.approval).toBeDefined();
  });

  it("parses `in 5m` + prompt → a once trigger and calls schedule", async () => {
    const { calls, tool } = harness();
    const res = await tool.execute({ when: "in 5m", prompt: "summarize my inbox" }, ctx);
    expect(res).toMatchObject({ ok: true, content: { scheduled: "sch_t" } });
    expect(calls).toEqual([{ prompt: "summarize my inbox", trigger: { kind: "once", at: T0 + 300_000 } }]);
  });

  it("parses `every 1h`, `when-file`, `when-url`, `on-event` forms", async () => {
    const { calls, tool } = harness();
    await tool.execute({ when: "every 1h", prompt: "check ci" }, ctx);
    await tool.execute({ when: "when-file ./out.json", prompt: "read it" }, ctx);
    await tool.execute({ when: "when-url https://x/health", prompt: "ping" }, ctx);
    await tool.execute({ when: "on-event deploy", prompt: "notify" }, ctx);
    expect(calls.map((c) => c.trigger.kind)).toEqual(["every", "monitor", "monitor", "event"]);
  });

  it("rejects empty when/prompt without scheduling", async () => {
    const { calls, tool } = harness();
    expect(await tool.execute({ when: "", prompt: "x" }, ctx)).toMatchObject({ ok: false });
    expect(await tool.execute({ when: "in 5m", prompt: "" }, ctx)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("rejects an unschedulable `when` (e.g. bad duration)", async () => {
    const { calls, tool } = harness();
    expect(await tool.execute({ when: "in 5q", prompt: "x" }, ctx)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });
});
