import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, createOmega, runAgent, tool } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";

const model = () => scriptedModel({ id: "desk-model", turns: ["Answer."] });
const desk = () => agent({ name: "Order support", instructions: "Answer.", model: "desk-model" });
/** The option warnings, without other warnings of the process. */
function optionWarnings() {
  const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  return () =>
    spy.mock.calls
      .filter(
        ([, details]) =>
          (details as { code?: string } | undefined)?.code === "OMEGA_OPTION_IGNORED",
      )
      .map(([text]) => String(text));
}

afterEach(() => vi.restoreAllMocks());

describe("options that have no effect where they stand", () => {
  it("warns once when an app option is given to one run, and the run goes on", async () => {
    const warnings = optionWarnings();
    const app = createOmega({
      providers: [scriptedModel({ id: "desk-model", turns: ["One.", "Two."] })],
      agents: [desk()],
    });
    const options = { sessionId: "s-1", spendBudget: { maxRunUsd: 1 } } as never;
    expect((await app.run("Hello", options)).content).toBe("One.");
    expect((await app.run("Hello", options)).content).toBe("Two.");
    expect(warnings()).toEqual([
      'The run option "spendBudget" was ignored: a run does not read it. Pass it to createOmega, or to runAgent beside "run".',
    ]);
  });

  it("warns the same when the agent is named first", async () => {
    const warnings = optionWarnings();
    const app = createOmega({ providers: [model()], agents: [desk()] });
    expect((await app.run("order-support", "Hello", { toolTimeoutMs: 5 } as never)).content).toBe(
      "Answer.",
    );
    expect(warnings()).toEqual([
      expect.stringContaining('The run option "toolTimeoutMs" was ignored'),
    ]);
  });

  it("warns when a run option is given beside run in runAgent", async () => {
    const warnings = optionWarnings();
    const signal = new AbortController().signal;
    expect(
      (await runAgent(desk(), "Hello", { providers: [model()], signal } as never)).content,
    ).toBe("Answer.");
    expect(warnings()).toEqual([
      'The runAgent option "signal" was ignored: it belongs to one run. Pass it inside "run": runAgent(agent, input, { run: { signal } }).',
    ]);
  });

  it("is silent when run holds the same value, and warns when it holds another", async () => {
    const warnings = optionWarnings();
    const signal = new AbortController().signal;
    const options = { signal, sessionId: "s-3", userId: "u-1" };
    await runAgent(desk(), "Hello", { providers: [model()], ...options, run: options } as never);
    expect(warnings()).toEqual([]);
    const run = { ...options, userId: "u-2" };
    await runAgent(desk(), "Hello", { providers: [model()], ...options, run } as never);
    expect(warnings()).toEqual([
      expect.stringContaining('The runAgent option "userId" was ignored'),
    ]);
  });

  it("warns when a tool has parameters and no inputSchema", () => {
    const warnings = optionWarnings();
    const fields = {
      description: "Look up.",
      parameters: { type: "object", properties: { id: { type: "string" } } },
      execute: () => 1,
    };
    tool({ name: "find_order", ...fields });
    tool({ name: "find_user", inputSchema: { id: "string" }, ...fields });
    tool({ name: "find\u001b[31m_shelf\n", ...fields });
    expect(warnings()).toEqual([
      'The field "parameters" of tool "find_order" was ignored, so the model sees a tool without arguments. Pass a JSON Schema as inputSchema, or a Zod schema as schema.',
      expect.stringContaining('of tool "find_shelf" was ignored'),
    ]);
  });

  it("is silent for options in their place", async () => {
    const warnings = optionWarnings();
    await runAgent(desk(), "Hello", {
      providers: [model()],
      maxTurns: 3,
      approveTool: () => ({ approved: false }),
      run: { sessionId: "s-2", signal: new AbortController().signal, maxToolCalls: 2 },
    });
    expect(warnings()).toEqual([]);
  });
});
