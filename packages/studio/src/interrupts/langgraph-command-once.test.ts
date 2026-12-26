// Pure: a resumeRun command's update/goto applies to the resume that carried it only. The bag a command leaves in the
// run's durable `workflowResumes` (its key `langgraph-command:<checkpoint>`, written for that one dispatch) must not
// reach a later resume at the same checkpoint, whether the adapter applied the command or refused it. And a command's
// resume answers the same pending set, under the same keys and ids, as an answer does (LGINTFU r3 and the pause marker):
// per-id keys `langgraph:id:<id>` and a resume map by id, also for a marked single interrupt that has an id. Each case
// goes through the seam run-execution.ts and executor.ts use: studioResumeInput(s), then studioLangGraphAnswers (the
// keys this resume answered), then langGraphResumeValue of exactly those keys.
import { describe, expect, it } from "vitest";
import type { AgentWorkflow, JsonObject, JsonValue, WorkflowRunRecord } from "@omega/core";
import type { StudioResumeRequest } from "@omega/studio-protocol";
import { studioLangGraphAnswers, studioResumeInput, studioResumeInputs } from "../resume-input.js";
import { langGraphResumeValue } from "./langgraph-pause.js";

const workflow = { id: "graph", metadata: { studioAdapter: "bridge", bridgeFramework: "langgraph" } } as unknown as AgentWorkflow;
const CHECKPOINT = "waiting";
// What langGraphCommandKey(CHECKPOINT) gives, spelt out so that, before the command exists, each case fails by name.
const COMMAND_KEY = `langgraph-command:${CHECKPOINT}`;

function waitingAt(value: unknown, workflowResumes: JsonObject, pause?: JsonValue): WorkflowRunRecord {
  const step = { nodeId: "agent", kind: "agent", status: "waiting", superstep: 0, waiting: { kind: "interrupt", value } };
  const bridge = { entryId: "graph", state: "native", revision: 0, ...(pause === undefined ? {} : { pause }) };
  return { status: "waiting", workflow, input: { input: "child", metadata: { workflowResumes } }, run: { status: "waiting", steps: [step], checkpoints: [
    { id: CHECKPOINT, phase: "waiting", superstep: 0, nextNodeIds: ["agent"], state: { steps: [step], bridge } }
  ] } } as unknown as WorkflowRunRecord;
}

// What the run's bag holds after a resumeRun `command: { update, goto }` at this checkpoint was dispatched.
const leftByCommand = { [COMMAND_KEY]: { update: { note: "n" }, goto: "side" } };

/** The resume value a resume (or a batch) sends, and the input it records, as resumeRun builds them. */
function resumeOf(record: WorkflowRunRecord, requests: readonly StudioResumeRequest[]): { value: unknown; input: ReturnType<typeof studioResumeInput> } {
  const resumed = requests.length === 1 ? studioResumeInput(record, requests[0]!) : studioResumeInputs(record, requests);
  const { answers, input } = studioLangGraphAnswers(record, requests, resumed);
  const value = answers.length === 0 ? undefined : langGraphResumeValue(record.workflow, record.run.steps, record.run.checkpoints.at(-1), input.metadata, answers);
  return { value, input };
}

describe("a LangGraph command applies once", () => {
  it("a plain answer after a command at the same checkpoint resumes with the answer alone", () => {
    const record = waitingAt({ question: "from a runtime child?" }, leftByCommand);
    const { value, input } = resumeOf(record, [{ checkpointId: CHECKPOINT, metadata: { workflowResumes: { [`langgraph:${CHECKPOINT}`]: "plain" } } }]);
    expect(value).toBe("plain");
    expect(Object.keys(input.metadata!.workflowResumes as JsonObject)).toEqual([`langgraph:${CHECKPOINT}`]);
  });

  it("a batch of answers by id after a command at the same checkpoint sends just their resume map", () => {
    const record = waitingAt([{ id: "a", value: 1 }, { id: "b", value: 2 }], leftByCommand);
    const { value, input } = resumeOf(record, [
      { checkpointId: CHECKPOINT, metadata: { workflowResumes: { "langgraph:id:a": "one" } } },
      { checkpointId: CHECKPOINT, metadata: { workflowResumes: { "langgraph:id:b": "two" } } }
    ]);
    expect(value).toEqual({ __omega_command__: { resume_map: { a: "one", b: "two" } } });
    expect(Object.keys(input.metadata!.workflowResumes as JsonObject).sort()).toEqual(["langgraph:id:a", "langgraph:id:b"]);
  });

  it("a new command after a command at the same checkpoint carries only its own fields", () => {
    const record = waitingAt({ question: "again?" }, leftByCommand);
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: "yes" } }]).value).toBe("yes");
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: { update: { note: "new" } } }]).value)
      .toEqual({ __omega_command__: { update: { note: "new" } } });
  });

  it("a resume with no decision after a command at the same checkpoint sends nothing of it", () => {
    const record = waitingAt({ question: "again?" }, leftByCommand);
    const { value, input } = resumeOf(record, [{ checkpointId: CHECKPOINT }]);
    expect(value).toBeUndefined();
    expect(Object.keys(input.metadata!.workflowResumes as JsonObject)).toEqual([]);
  });
});

describe("a LangGraph command answers the pending set an answer does (per-id keys and the pause marker)", () => {
  it("at an unmarked single interrupt without an id, resume goes bare beside update and goto, keyed by the checkpoint", () => {
    const record = waitingAt({ question: "ok?" }, {});
    const { value, input } = resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: "yes", update: { note: "n" }, goto: "side" } }]);
    expect(value).toEqual({ __omega_command__: { resume: "yes", update: { note: "n" }, goto: "side" } });
    expect(input.metadata!.workflowResumes).toMatchObject({ [`langgraph:${CHECKPOINT}`]: "yes" });
  });

  it("at a marked single interrupt with an id, resume is its answer, sent as a resume map of that id and keyed by it", () => {
    const pause = { kind: "interrupt", interrupts: [{ id: "i-1", value: { question: "ok?" } }] };
    const record = waitingAt({ question: "ok?" }, {}, pause);
    const { value, input } = resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: "yes", update: { note: "n" } } }]);
    expect(value).toEqual({ __omega_command__: { resume_map: { "i-1": "yes" }, update: { note: "n" } } });
    expect(input.metadata!.workflowResumes).toMatchObject({ "langgraph:id:i-1": "yes" });
    expect(input.metadata!.studioLangGraphAnswers).toEqual({ checkpointId: CHECKPOINT, keys: ["langgraph:id:i-1", COMMAND_KEY] });
    // As native LangGraph: a map of exactly the pending interrupt's id is a resume map, so the node gets "yes".
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: { "i-1": "yes" } } }]).value)
      .toEqual({ __omega_command__: { resume_map: { "i-1": "yes" } } });
    // Any other map, including one with that id among other keys, stays that one interrupt's answer.
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: { "i-1": "yes", note: 1 } } }]).value)
      .toEqual({ __omega_command__: { resume_map: { "i-1": { "i-1": "yes", note: 1 } } } });
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: { other: "yes" } } }]).value)
      .toEqual({ __omega_command__: { resume_map: { "i-1": { other: "yes" } } } });
  });

  it("carries goto Send targets and update pairs verbatim into the one native Command envelope", () => {
    const record = waitingAt({ question: "ok?" }, {});
    const command = { resume: "yes", update: [["steps", ["a"]], ["steps", ["b"]]], goto: ["side", { node: "late", input: { total: 3 } }] };
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command } as unknown as StudioResumeRequest]).value)
      .toEqual({ __omega_command__: command });
    const send = { goto: { node: "late", input: null } };
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: send } as unknown as StudioResumeRequest]).value)
      .toEqual({ __omega_command__: send });
  });

  it("at a marked single interrupt, a goto alone sends no resume", () => {
    const pause = { kind: "interrupt", interrupts: [{ id: "i-1", value: "q" }] };
    expect(resumeOf(waitingAt("q", {}, pause), [{ checkpointId: CHECKPOINT, command: { goto: ["side"] } }]).value)
      .toEqual({ __omega_command__: { goto: ["side"] } });
  });

  it("at marked interrupts, resume maps their ids (a subset allowed) under the per-id keys; an id not pending is refused", () => {
    const interrupts = [{ id: "a", value: { branch: "left" } }, { id: "b", value: { branch: "right" } }];
    // The recorded value is not list-shaped: only the marker says these are two interrupts with these ids.
    const record = waitingAt("recorded value", {}, { kind: "interrupts", interrupts });
    const { value, input } = resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: { b: "two" }, goto: "side" } }]);
    expect(value).toEqual({ __omega_command__: { resume_map: { b: "two" }, goto: "side" } });
    expect(input.metadata!.workflowResumes).toMatchObject({ "langgraph:id:b": "two" });
    expect(Object.keys(input.metadata!.workflowResumes as JsonObject)).not.toContain("langgraph:id:a");
    for (const resume of [{ c: "x" }, "not a map", { a: null }] as JsonValue[]) {
      expect(() => studioResumeInput(record, { checkpointId: CHECKPOINT, command: { resume } }), JSON.stringify(resume)).toThrow(expect.objectContaining({ status: 409 }));
    }
  });

  it("an answer by the id of a question that does not wait is refused: sent twice, it never answers the next question", () => {
    const [first, second, third] = ["1", "2", "3"].map((digit) => digit.repeat(32)) as [string, string, string];
    const refusal = (record: WorkflowRunRecord, resume: JsonValue): unknown => {
      try { studioResumeInput(record, { checkpointId: CHECKPOINT, command: { resume } }); } catch (error) {
        const { status, message, details } = error as { status: number; message: string; details: JsonObject };
        return { status, message: message.split(". ")[0], details };
      }
      return "taken";
    };
    const answered = { status: 409, message: "This question has been answered already; another one waits" };
    const one = waitingAt({ question: "pay?" }, { [`langgraph:id:${first}`]: "yes" }, { kind: "interrupt", interrupts: [{ id: second, value: { question: "pay?" } }] });
    expect(refusal(one, { [first]: "yes" })).toEqual({ ...answered, details: { refusal: "interrupt_already_answered", interruptIds: [first], pendingInterruptIds: [second] } });
    expect(refusal(one, { [first]: "yes", [third]: "yes" })).toMatchObject(answered);
    expect(refusal(one, { [third]: "yes" })).toMatchObject({ status: 409, message: "No question with this interrupt id waits here; another one does", details: { refusal: "interrupt_not_pending" } });
    // The answers of the question that waits, in the forms LangGraph takes; a map with any other key is an answer itself.
    for (const resume of [{ [second]: "yes" }, { [first]: "no", [second]: "yes" }, "yes"]) {
      expect(resumeOf(one, [{ checkpointId: CHECKPOINT, command: { resume } }]).value, JSON.stringify(resume)).toEqual({ __omega_command__: { resume_map: { [second]: "yes" } } });
    }
    expect(resumeOf(one, [{ checkpointId: CHECKPOINT, command: { resume: { [first]: "yes", note: 1 } } }]).value)
      .toEqual({ __omega_command__: { resume_map: { [second]: { [first]: "yes", note: 1 } } } });
    // The id of its row in Studio's interrupts names a question too.
    const row = (id: string): string => `workflow_run_1:wait:langgraph:id:${id}`;
    expect(resumeOf(one, [{ checkpointId: CHECKPOINT, command: { resume: { [row(second)]: "yes" } } }]).value).toEqual({ __omega_command__: { resume_map: { [second]: "yes" } } });
    expect(refusal(one, { [row(first)]: "yes" })).toMatchObject({ ...answered, details: { interruptIds: [row(first)], pendingInterruptIds: [second] } });
    // A pause of an older bridge has no id: LangGraph reads its own ids itself, and a row's id is compared with the checkpoint.
    const unmarked = waitingAt({ question: "pay?" }, { "langgraph:earlier": "yes" });
    expect(resumeOf(unmarked, [{ checkpointId: CHECKPOINT, command: { resume: { [first]: "yes" } } }]).value).toEqual({ [first]: "yes" });
    expect(resumeOf(unmarked, [{ checkpointId: CHECKPOINT, command: { resume: { [`run:wait:langgraph:${CHECKPOINT}`]: "yes" } } }]).value).toBe("yes");
    expect(refusal(unmarked, { "run:wait:langgraph:earlier": "yes" })).toMatchObject(answered);
    const two = waitingAt("both", { [`langgraph:id:${first}`]: "yes" }, { kind: "interrupts", interrupts: [{ id: second, value: "a" }, { id: third, value: "b" }] });
    expect(refusal(two, { [first]: "yes" })).toEqual({ ...answered, details: { refusal: "interrupt_already_answered", interruptIds: [first], pendingInterruptIds: [second, third] } });
    expect(refusal(two, { [first]: "yes", [second]: "yes" })).toMatchObject(answered);
    expect(resumeOf(two, [{ checkpointId: CHECKPOINT, command: { resume: { [row(second)]: "yes", [third]: "no" } } }]).value).toEqual({ __omega_command__: { resume_map: { [second]: "yes", [third]: "no" } } });
    expect(refusal(two, { [row(second)]: "yes", [second]: "no" })).toMatchObject({ status: 409, message: `command.resume answers interrupt ${second} more than once` });
  });

  it("at a marked interrupt() whose value looks like several, the command answers that one interrupt", () => {
    const listShaped = [{ id: "first", value: 1 }, { id: "second", value: 2 }];
    const record = waitingAt(listShaped, {}, { kind: "interrupt", interrupts: [{ id: "only", value: listShaped }] });
    expect(resumeOf(record, [{ checkpointId: CHECKPOINT, command: { resume: "yes" } }]).value)
      .toEqual({ __omega_command__: { resume_map: { only: "yes" } } });
  });

  it("at a marked breakpoint, a command is refused (409): a breakpoint takes Continue", () => {
    const record = waitingAt({ breakpoint: "before", node: "x" }, {}, { kind: "breakpoint", breakpoint: "before", node: "x" });
    expect(() => studioResumeInput(record, { checkpointId: CHECKPOINT, command: { goto: "x" } })).toThrow(expect.objectContaining({ status: 409 }));
  });
});
