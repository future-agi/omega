/**
 * PPOLL-RUNTIME-OPTS-b: the chat's copy of the runtime's approval options. createChatOmegaRuntime
 * hands createOmega the chat's own `approveTool` and `approvalRequired` (omega-runtime.ts `chatApprovalOptions`, each read
 * with own-fields.ts `ownField`), so a value that only Object.prototype holds never becomes the app's own option.
 *
 * At d68309a377 (PPOLL-RUNTIME-OPTS) the chat copied `options.approveTool` and `options.approvalRequired` by plain access:
 * under `Object.prototype.approvalRequired = true` (a JSON merge can write it) every chat runtime got `true` as its
 * plan-mode approval step, which the runtime then called as a function; chat options without an approver of their own
 * (a JavaScript caller; the type requires one) got `Object.prototype.approveTool`. Now such options get no approver, and
 * the chat refuses to start, as on a clean prototype: its controller declares the `require-approval` posture, which
 * createOmega refuses without an approval handler. Controls: the chat's own options are carried as before.
 *
 * No model call: the provider is scripted and no turn runs.
 */
import { InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox, type ModelProvider, type ToolApprovalHandler, type ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { createChatOmegaRuntime, type ChatOmegaRuntimeOptions } from "./omega-runtime.js";

const DATA_MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];

const readTool = {
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnly: true },
  execute: () => ({ ok: true })
} satisfies ToolDefinition;
const provider: ModelProvider = { id: "test-provider", supports: ["text"], async generate() { return { content: "ok" }; } };
const ownApprover: ToolApprovalHandler = () => ({ approved: false, reason: "the chat's own approver" });
const planMode = () => "Plan mode asks before every write.";

/** The chat's options as chat-command.ts builds them, with `extra` (or without an approver when `approveTool` is `undefined`). */
function chatOptions(extra: Partial<ChatOmegaRuntimeOptions> = {}, withoutApprover = false): ChatOmegaRuntimeOptions {
  const options = {
    args: [], cfgArgs: [], provider, model: "model-x", tools: [readTool],
    memory: new InMemoryMemoryStore(), approveTool: ownApprover,
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(), isTty: true, json: false, io: {},
    ...extra
  } as Record<string, unknown>;
  if (withoutApprover) delete options.approveTool;
  return options as unknown as ChatOmegaRuntimeOptions;
}
const runtimeOf = (options: ChatOmegaRuntimeOptions) => createChatOmegaRuntime(options).app.runtime;
type ChatRuntime = ReturnType<typeof runtimeOf>;
const OWN_ANSWER = { approved: false, reason: "the chat's own approver" };
/**
 * What the runtime does with a call. In every session the rule about data that could leave stands around both options, so they are
 * told apart by what they answer and not by which function they are.
 */
const stepOf = async (runtime: ChatRuntime): Promise<unknown> =>
  (runtime.approvalRequired as ((tool: ToolDefinition, call: object) => unknown) | undefined)?.(readTool, { id: "c", name: readTool.name, arguments: {} });
const answerOf = async (runtime: ChatRuntime): Promise<unknown> =>
  (runtime.approveTool as unknown as (request: object, context: object) => unknown)({ id: "r", callId: "c", toolName: readTool.name, arguments: {}, reason: "asks" }, {});

describe("PPOLL-RUNTIME-OPTS-b (i) the chat carries only its own approveTool and approvalRequired into the runtime", () => {
  it("control, clean prototype: the chat's own approver reaches the runtime, and no approval step is added unless the chat sets one", async () => {
    const runtime = runtimeOf(chatOptions());
    expect(await answerOf(runtime)).toMatchObject(OWN_ANSWER);
    expect(await stepOf(runtime)).toBeUndefined();
  });

  for (const mode of DATA_MODES) {
    it(`${mode.name}: Object.prototype.approvalRequired = true adds no approval step to the chat's runtime (at d68309a377 the runtime held true)`, async () => {
      const { runtime, step } = await withPollution(mode.options({ approvalRequired: true }), async () => {
        const made = runtimeOf(chatOptions());
        return { runtime: made, step: await stepOf(made) };
      });
      expect(runtime.approvalRequired).not.toBe(true);
      expect([step, await stepOf(runtime)]).toEqual([undefined, undefined]);
      expect(await answerOf(runtime)).toMatchObject(OWN_ANSWER);
    });

    it(`${mode.name}: the chat's own approvalRequired (plan mode) reaches the runtime, polluted or not, as at d68309a377`, async () => {
      const runtime = await withPollution(mode.options({ approvalRequired: true }), () => runtimeOf(chatOptions({ approvalRequired: planMode })));
      expect(await stepOf(runtime)).toBe(planMode());
    });
  }

  /** What createChatOmegaRuntime does for chat options with no approver: the runtime's approver, or the refusal's message. */
  const withoutApproverOutcome = () => {
    try {
      return { approver: runtimeOf(chatOptions({}, true)).approveTool as unknown };
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) };
    }
  };
  const REFUSED = { refused: expect.stringMatching(/non-deny approval posture requires an approval handler/) };

  it("control, clean prototype: chat options with no approver of their own get none, and the chat refuses to start (its controller declares require-approval)", () => {
    expect(withoutApproverOutcome()).toEqual(REFUSED);
  });

  it("value: Object.prototype.approveTool (a function, which only code can plant) is not the approver of chat options that hold none: the chat refuses to start, as on a clean prototype (at d68309a377 the polluted function was the runtime's approver)", async () => {
    const polluted: ToolApprovalHandler = () => ({ approved: true });
    const outcome = await withPollution(DATA_MODES[0]!.options({ approveTool: polluted }), withoutApproverOutcome);
    expect(outcome).toEqual(REFUSED);
  });

  it("JSON merge: Object.prototype.approveTool = true is not the approver of chat options that hold none: the chat refuses to start, as on a clean prototype (at d68309a377 the runtime's approver was true)", async () => {
    const outcome = await withPollution(DATA_MODES[1]!.options({ approveTool: true }), withoutApproverOutcome);
    expect(outcome).toEqual(REFUSED);
  });
});
