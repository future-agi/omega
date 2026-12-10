/**
 * The team's answer is integrated, checked, and honest about failed parts.
 *
 * After the last wave an optional integrating step (`integrate`) reads the members' results and the work directory
 * and writes the final answer; an optional completion check (`completionCheck`) runs on that answer. The result's
 * `finalAnswer` is the integrated answer, or the joined text, followed by a note naming each part that is not done,
 * a failed integration and a failed check; `unfinishedSubtasks` names the parts that are not done. With every
 * subtask done and no integration, `finalAnswer` is the joined text `mergedArtifact` has always been.
 *
 * Fake executors and scripted providers only; a member that "returns nothing" sends the `worker-error:` text an
 * agent-harness member runner sends for an empty answer, or an empty string. The runtime's internal failure markers
 * never reach the final answer's body: its note names the parts instead.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createMockDecompositionProvider,
  getAbortedSocietyRunResult,
  runSociety,
  type SocietyCandidate,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];

const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];

const THREE_PARTS = [
  { id: "subtask-1", objective: "Write the notes on the parser", role: "explore", dependsOn: [], successCriterion: "notes exist" },
  { id: "subtask-2", objective: "Write the parser", role: "implement", dependsOn: [], successCriterion: "the parser exists" },
  { id: "subtask-3", objective: "Review the parser", role: "review", dependsOn: [], successCriterion: "a review exists" },
];

const TEXT: Readonly<Record<string, string>> = {
  "subtask-1": "Notes: the parser reads CSV.",
  "subtask-2": "Parser: written in parse.ts.",
  "subtask-3": "Review: the parser handles quoted fields.",
};

/** The result fields these tests read, as they read them. */
interface AnswerView {
  readonly finalAnswer?: string;
  readonly unfinishedSubtasks?: readonly { readonly subtaskId: string; readonly objective: string; readonly assignee: string; readonly state: string; readonly reason: string }[];
  readonly integration?: { readonly outcome: string; readonly readSubtaskIds: readonly string[]; readonly reason?: string };
  readonly completionCheck?: { readonly passed: boolean; readonly reason?: string };
}
const view = (result: SocietyRunResult): AnswerView => result as unknown as AnswerView;

const decisions = (result: SocietyRunResult, type: string): Record<string, unknown>[] => result.trace.events
  .filter((event) => event.kind === "agent.society.decision")
  .map((event) => (event.metadata ?? {}) as Record<string, unknown>)
  .filter((metadata) => metadata["type"] === type);

/** Each member answers with its subtask's text; the members named in `fail` send the harness's empty-answer text. */
function executor(fail: readonly string[] = []): NonNullable<SocietyRuntimeOptions["workerExecutor"]> {
  return async (input) => fail.includes(input.subtaskId)
    ? `worker-error:${input.subtaskId}:${input.assignee}:member ended failed`
    : TEXT[input.subtaskId] ?? "";
}

function options(extra: Readonly<Record<string, unknown>>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(THREE_PARTS),
    checkQuotedCriteria: false,
    workerExecutor: executor(),
    termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 15_000 },
    ...(extra as Partial<SocietyRuntimeOptions>),
  };
}

const made: string[] = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("failed parts are named", () => {
  it("a second member returns nothing: the run is not completed", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-status" },
      options({ workerExecutor: executor(["subtask-2"]) }));
    expect(result.status).not.toBe("completed");
    expect(result.subtaskExecution?.find((row) => row.subtaskId === "subtask-2")?.state).toBe("failed");
  });

  it("a second member returns nothing: the failed subtask is named in the result and in the final answer", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-named" },
      options({ workerExecutor: executor(["subtask-2"]) }));
    const owner = result.subtaskExecution?.find((row) => row.subtaskId === "subtask-2")?.assignee;
    expect(view(result).unfinishedSubtasks).toEqual([{
      subtaskId: "subtask-2",
      objective: "Write the parser",
      assignee: owner,
      state: "failed",
      reason: "worker model call failed: member ended failed",
    }]);
    const answer = view(result).finalAnswer ?? "";
    // The two texts that were written are there, and so is the part that was not.
    expect(answer).toContain(TEXT["subtask-1"]);
    expect(answer).toContain(TEXT["subtask-3"]);
    expect(answer).toContain("Not done (1 of 3 parts):");
    expect(answer).toContain(`- subtask-2, owned by ${owner}, failed: worker model call failed: member ended failed`);
    // mergedArtifact keeps its meaning: the joined artifacts, without the note.
    expect(result.mergedArtifact).not.toContain("Not done");
  });

  it("a member that returns an empty answer: the run is not completed, the part is named, and no internal marker reaches the answer", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-empty" },
      options({ workerExecutor: async (input: { readonly subtaskId: string }) => (input.subtaskId === "subtask-2" ? "" : TEXT[input.subtaskId] ?? "") }));
    expect(result.status).not.toBe("completed");
    const owner = result.subtaskExecution?.find((row) => row.subtaskId === "subtask-2")?.assignee;
    expect(view(result).unfinishedSubtasks).toEqual([{
      subtaskId: "subtask-2",
      objective: "Write the parser",
      assignee: owner,
      state: "degraded",
      reason: "the member returned no answer",
    }]);
    const answer = view(result).finalAnswer ?? "";
    expect(answer).toContain(TEXT["subtask-1"]);
    expect(answer).toContain(TEXT["subtask-3"]);
    expect(answer).toContain(`- subtask-2, owned by ${owner}, degraded: the member returned no answer`);
    expect(answer).not.toContain("empty-artifact:");
    expect(answer).not.toContain("dependent subtasks must recover");
  });

  it("with an integrating step and a failed part, the integrator is told the part and the answer names it", async () => {
    const seen: { unfinished?: readonly { readonly subtaskId: string }[]; parts?: readonly { readonly subtaskId: string; readonly state: string }[] } = {};
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-failed-part" },
      options({
        workerExecutor: executor(["subtask-2"]),
        integratorMode: "rewrite",
        integrate: async (input: { readonly unfinishedSubtasks: readonly { readonly subtaskId: string }[]; readonly parts: readonly { readonly subtaskId: string; readonly state: string }[] }) => {
          seen.unfinished = input.unfinishedSubtasks;
          seen.parts = input.parts;
          return "Integrated from notes and review.";
        },
      }));
    expect(seen.unfinished?.map((part) => part.subtaskId)).toEqual(["subtask-2"]);
    expect(seen.parts?.map((part) => [part.subtaskId, part.state])).toEqual([["subtask-1", "done"], ["subtask-2", "failed"], ["subtask-3", "done"]]);
    const answer = view(result).finalAnswer ?? "";
    expect(answer.startsWith("Integrated from notes and review.")).toBe(true);
    expect(answer).toContain("subtask-2");
    expect(result.status).not.toBe("completed");
  });
});

describe("the integrating step", () => {
  it("with every subtask done, the integrating step's answer is the output", async () => {
    const work = mkdtempSync(join(tmpdir(), "soc-int-"));
    made.push(work);
    const inputs: Record<string, unknown>[] = [];
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-done" },
      options({
        workDirectory: work,
        integratorMode: "rewrite",
        integrate: async (input: Record<string, unknown>) => {
          inputs.push(input);
          return "One answer: a CSV parser in parse.ts that handles quoted fields.";
        },
      }));
    expect(view(result).finalAnswer).toBe("One answer: a CSV parser in parse.ts that handles quoted fields.");
    expect(result.status).toBe("completed");
    expect(inputs).toHaveLength(1);
    const input = inputs[0]!;
    expect(input["goal"]).toBe("Write notes, a parser and a review");
    expect(input["workDirectory"]).toBe(work);
    expect(input["joinedArtifact"]).toBe(result.mergedArtifact);
    expect(input["unfinishedSubtasks"]).toEqual([]);
    expect(input["signal"]).toBeInstanceOf(AbortSignal);
    expect((input["parts"] as { readonly subtaskId: string; readonly artifact?: string }[]).map((part) => [part.subtaskId, part.artifact]))
      .toEqual([["subtask-1", TEXT["subtask-1"]], ["subtask-2", TEXT["subtask-2"]], ["subtask-3", TEXT["subtask-3"]]]);
    expect(view(result).integration).toEqual({ outcome: "integrated", readSubtaskIds: ["subtask-1", "subtask-2", "subtask-3"] });
    // A decision event lists the artifacts the integrating step read.
    const events = decisions(result, "society-integration");
    expect(events).toHaveLength(1);
    expect(events[0]?.["read"]).toEqual(["subtask-1", "subtask-2", "subtask-3"]);
    expect(events[0]?.["outcome"]).toBe("integrated");
  });

  it("integrate: true is one call to the worker model, which reads every member's result", async () => {
    const requests: ModelRequest[] = [];
    const workerProvider: ModelProvider = {
      id: "scripted-integrator",
      supports: ["text"],
      billing: "free",
      async generate(request: ModelRequest) {
        requests.push(request);
        return { content: "Model-integrated answer." };
      },
    };
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-model" },
      options({ workerProvider, integrate: true, integratorMode: "rewrite" }));
    expect(requests).toHaveLength(1);
    const text = requests[0]!.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
    for (const id of ["subtask-1", "subtask-2", "subtask-3"]) expect(text).toContain(TEXT[id]);
    expect(view(result).finalAnswer).toBe("Model-integrated answer.");
    expect(result.status).toBe("completed");
  });

  it("an integrating step that throws: the joined text is the answer, it says why, and the run is not completed", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-throws" },
      options({ integratorMode: "rewrite", integrate: async () => { throw new Error("integrator crashed"); } }));
    const answer = view(result).finalAnswer ?? "";
    expect(answer.startsWith(result.mergedArtifact)).toBe(true);
    expect(answer).toContain("The parts were not integrated: integrator crashed");
    expect(view(result).integration?.outcome).toBe("failed");
    expect(result.status).toBe("partial");
  });
});

describe("the completion check", () => {
  it("a completion check that fails is reported, and the run is not completed", async () => {
    const work = mkdtempSync(join(tmpdir(), "soc-check-"));
    made.push(work);
    const checked: { answer?: unknown; workDirectory?: unknown } = {};
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "check-fails" },
      options({
        workDirectory: work,
        completionCheck: async (input: { readonly answer: string; readonly workDirectory?: string }) => {
          checked.answer = input.answer;
          checked.workDirectory = input.workDirectory;
          return { passed: false, reason: "2 of 5 tests fail" };
        },
      }));
    expect(checked.answer).toBe(result.mergedArtifact);
    expect(checked.workDirectory).toBe(work);
    expect(view(result).completionCheck).toEqual({ passed: false, reason: "2 of 5 tests fail" });
    expect(result.status).toBe("partial");
    expect(view(result).finalAnswer).toContain("The completion check did not pass: 2 of 5 tests fail");
    expect(decisions(result, "society-completion-check").map((event) => event["passed"])).toEqual([false]);
  });

  it("a completion check that passes keeps the run completed; one that throws is reported as not passed", async () => {
    const passing = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "check-passes" },
      options({ completionCheck: () => ({ passed: true }) }));
    expect(view(passing).completionCheck).toEqual({ passed: true });
    expect(passing.status).toBe("completed");
    expect(view(passing).finalAnswer).toBe(passing.mergedArtifact);

    const throwing = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "check-throws" },
      options({ completionCheck: () => { throw new Error("checker missing"); } }));
    expect(view(throwing).completionCheck?.passed).toBe(false);
    expect(view(throwing).completionCheck?.reason).toContain("checker missing");
    expect(throwing.status).toBe("partial");
  });
});

describe("what does not change", () => {
  it("with every subtask done and no integration, mergedArtifact is the joined text and no integration is recorded", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-off-pin" }, options({}));
    expect(result.status).toBe("completed");
    expect(result.mergedArtifact.split("\n---\n").sort()).toEqual([TEXT["subtask-1"], TEXT["subtask-2"], TEXT["subtask-3"]].sort());
    expect(view(result).integration).toBeUndefined();
    expect(view(result).completionCheck).toBeUndefined();
    expect(decisions(result, "society-integration")).toEqual([]);
    expect(decisions(result, "society-completion-check")).toEqual([]);
  });

  it("with every subtask done and no integration, the final answer is today's joined text", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-off" }, options({}));
    expect(view(result).finalAnswer).toBe(result.mergedArtifact);
    expect(view(result).unfinishedSubtasks).toEqual([]);
  });

  it("member artifacts stay in the trace when an integrating step runs", async () => {
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-trace" },
      options({ integratorMode: "rewrite", integrate: async () => "Integrated." }));
    const sent = result.trace.events
      .filter((event) => event.kind === "agent.message.sent")
      .map((event) => String((event as { readonly message?: { readonly content?: unknown } }).message?.content ?? ""));
    for (const id of ["subtask-1", "subtask-2", "subtask-3"]) expect(sent).toContain(TEXT[id]);
  });

  it("an aborted run still rejects with the members' work, and the integrating step does not run", async () => {
    const controller = new AbortController();
    let integrated = false;
    const error = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "int-abort" },
      options({
        signal: controller.signal,
        integrate: async () => { integrated = true; return "never"; },
        workerExecutor: async (input: { readonly subtaskId: string; readonly signal?: AbortSignal }) => {
          if (input.subtaskId !== "subtask-2") return TEXT[input.subtaskId] ?? "";
          controller.abort();
          return new Promise<string>((_resolve, reject) => {
            if (input.signal?.aborted === true) reject(new Error("aborted"));
            input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      })).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    const snapshot = getAbortedSocietyRunResult(error, "int-abort");
    expect(snapshot?.subtaskExecution?.find((row) => row.subtaskId === "subtask-1")?.state).toBe("done");
    expect(integrated).toBe(false);
  });
});
