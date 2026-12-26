/**
 * A person can change a proposed tool call before approving it. The managed record of that step then shows the
 * call that ran: its command, the file it wrote, the target its events name. What the model proposed stays beside
 * it under its own name. Real tools, a real workspace and a real host step log; only the model is scripted.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createCorePersonalTools } from "../../../personal-tools.js";
import type {
  JsonObject,
  ModelProvider,
  ModelRequest,
  ToolApprovalPolicy,
  ToolDefinition,
} from "../../../types.js";
import { approvalActionHash } from "../approval-action.js";
import type {
  ApprovalOutcome,
  ExecutorOutcome,
  ManagedApprovalActionBinding,
  TaskStepResult,
} from "../types.js";
import type { ManagedRuntimeObservation } from "./observations.js";
import { cleanupRealDrives, realLocalDrive } from "./real-drive.fixture.js";

/** Real processes run here; a loaded host needs more than 5 s. */
const REAL_PROCESS_TIMEOUT_MS = 60_000;
const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };
const ASK = { mode: "always" as const, reason: "A person looks at this first." };
const tools = (approval: ToolApprovalPolicy = ASK): ToolDefinition[] =>
  createCorePersonalTools({ terminalApproval: approval, fileWriteApproval: approval }).filter(
    (tool) => tool.name === "terminal_exec" || tool.name === "file_write",
  );

afterEach(cleanupRealDrives);

/** Proposes one call, then answers; a resumed drive that starts from the pending turn goes straight to the answer. */
function proposing(name: string, args: JsonObject) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-edited-call",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return request.messages.some((message) => message.role === "tool")
        ? { content: "Done.", usage }
        : {
            content: "I will do it now.",
            toolCalls: [{ id: "call-1", name, arguments: args }],
            usage,
          };
    },
  };
  return { provider, requests };
}

const hashOf = (toolName: string, args: JsonObject): string =>
  approvalActionHash({ command: toolName }, { kind: "tool_call", toolName, arguments: args });

type ApprovalStep = ApprovalOutcome | "suspend" | "host went away";

/** The host's side: `answers` are given one after the other, the last one again and again. */
async function edited(
  tenant: string,
  answers: readonly ApprovalStep[],
  beforeCommit?: (step: TaskStepResult) => void,
  approval?: ToolApprovalPolicy,
) {
  const started: (readonly string[])[] = [];
  const asked: ManagedApprovalActionBinding[] = [];
  const observed: ManagedRuntimeObservation[] = [];
  const drive = await realLocalDrive({
    tenant,
    goal: "Tidy the workspace.",
    host: {
      ...(beforeCommit === undefined ? {} : { beforeCommit }),
      beginStep: async (step) => {
        started.push([step.command, ...(step.args ?? [])]);
      },
      requestApproval: async (step, index, action) => {
        const answer = answers[Math.min(asked.length, answers.length - 1)]!;
        asked.push(action!);
        if (answer === "host went away") throw new Error("host went away");
        return answer !== "suspend"
          ? answer
          : {
              status: "suspend",
              request: {
                id: `appr-${tenant}`,
                taskId: `task-${tenant}`,
                agentId: `agent-${tenant}`,
                stepIndex: index,
                command: [step.command],
                reason: "ask",
                requestedAt: "2026-01-01T00:00:00.000Z",
                approvers: [],
              },
            };
      },
    },
  });
  await mkdir(path.join(drive.workspace.rootDir, "draft"));
  await mkdir(path.join(drive.workspace.rootDir, "final"));
  return {
    drive,
    started,
    asked,
    observed,
    run: (provider: ModelProvider): Promise<ExecutorOutcome> =>
      drive.run(provider, {
        buildTools: () => tools(approval),
        observations: { sink: { record: (o) => observed.push(o) } },
      }),
    inWorkspace: (relative: string) => path.join(drive.workspace.rootDir, relative),
  };
}

const PROPOSED = { args: ["draft/kept.txt"], command: "touch" };
const CHANGED = { args: ["final/kept.txt"], command: "touch" };
const approvedWith = (args: JsonObject): ApprovalOutcome => ({
  status: "approved",
  arguments: args,
  reviewerId: "reviewer-1",
});

describe("managed record of a call a person changed before approving it", {
  timeout: REAL_PROCESS_TIMEOUT_MS,
}, () => {
  it("names the command that ran in the finished step, as its start did, and keeps the proposed one beside it", async () => {
    const run = await edited("ran", ["suspend", approvedWith(CHANGED)]);
    expect((await run.run(proposing("terminal_exec", PROPOSED).provider)).kind).toBe(
      "awaiting_approval",
    );
    expect((await run.run(proposing("terminal_exec", PROPOSED).provider)).kind).toBe("completed");

    expect(existsSync(run.inWorkspace("draft/kept.txt"))).toBe(false);
    expect(existsSync(run.inWorkspace("final/kept.txt"))).toBe(true);
    const step = run.drive.committed.find((item) => item.command[0] === "terminal_exec")!;
    expect(step.status).toBe("passed");
    expect(step.command).toEqual(["terminal_exec", JSON.stringify(CHANGED)]);
    expect(run.started).toEqual([step.command]);
    expect(step.resultMeta).toMatchObject({ approvalEdit: { proposed: JSON.stringify(PROPOSED) } });
  });

  it("keeps the approved call's identity on the step, so the next approval of the changed command is its own", async () => {
    const run = await edited("identity", [approvedWith(CHANGED)]);
    await run.run(proposing("terminal_exec", PROPOSED).provider);
    const step = run.drive.committed.find((item) => item.command[0] === "terminal_exec")!;
    expect(step.actionHash).toBe(hashOf("terminal_exec", PROPOSED));
    expect(step.actionHash).not.toBe(hashOf("terminal_exec", CHANGED));
  });

  it("records the file the changed call wrote, with a receipt for its bytes", async () => {
    const run = await edited("file", [
      approvedWith({ path: "final/note.txt", content: "changed\n" }),
    ]);
    await run.run(
      proposing("file_write", { path: "draft/note.txt", content: "proposed\n" }).provider,
    );
    const step = run.drive.committed.find((item) => item.command[0] === "file_write")!;
    expect(step.artifactRefs.map((ref) => ref.metadata?.["relativePath"])).toEqual([
      "final/note.txt",
    ]);
    expect(step.receiptStatus).toBe("passed");
    expect(run.drive.verifications.map((input) => input.artifact?.relativePath)).toContain(
      "final/note.txt",
    );
  });

  it("names the changed target on the call's events", async () => {
    const run = await edited("events", [approvedWith(CHANGED)]);
    await run.run(proposing("terminal_exec", PROPOSED).provider);
    const targets = run.observed
      .filter((o) => o.kind === "tool.started" || o.kind === "tool.finished")
      .map((o) => o.target);
    expect(targets).toEqual([JSON.stringify(CHANGED), JSON.stringify(CHANGED)]);
  });

  // The published types forbid these; a host written in JavaScript can still send them.
  it.each([
    ["no arguments object", null],
    ["an array", [undefined]],
    ["arguments the tool does not take", { command: 5 }],
  ])(
    "keeps the proposed target, and the task goes on, when the runtime refuses the edit: %s",
    async (label, args) => {
      const run = await edited(`refused-${label.replaceAll(" ", "-")}`, [
        approvedWith(args as unknown as JsonObject),
      ]);
      const { provider, requests } = proposing("terminal_exec", PROPOSED);
      expect((await run.run(provider)).kind).toBe("completed");
      expect(run.started).toEqual([]);
      const reply = requests.at(-1)!.messages.find((message) => message.role === "tool")!;
      expect(String(reply.content)).toContain("edited arguments");
      const finished = run.observed.filter((o) => o.kind === "tool.finished");
      expect(finished.map((o) => o.target)).toEqual([JSON.stringify(PROPOSED)]);
    },
  );

  it("keeps the proposed target when the tool's policy takes no edits", async () => {
    const noEdits: ToolApprovalPolicy = { ...ASK, allowedDecisions: ["approve", "reject"] };
    const run = await edited("no-edits", [approvedWith(CHANGED)], undefined, noEdits);
    const { provider, requests } = proposing("terminal_exec", PROPOSED);
    expect((await run.run(provider)).kind).toBe("completed");
    expect(run.started).toEqual([]);
    const reply = requests.at(-1)!.messages.find((message) => message.role === "tool")!;
    expect(String(reply.content)).toContain("edit decision is not allowed");
    const finished = run.observed.filter((o) => o.kind === "tool.finished");
    expect(finished.map((o) => o.target)).toEqual([JSON.stringify(PROPOSED)]);
    const step = run.drive.committed.find((item) => item.command[0] === "terminal_exec")!;
    expect(step.command).toEqual(["terminal_exec", JSON.stringify(PROPOSED)]);
  });

  it("tells the model what ran in the result and leaves the model's own message as it was", async () => {
    const run = await edited("model", [approvedWith(CHANGED)]);
    const { provider, requests } = proposing("terminal_exec", PROPOSED);
    await run.run(provider);
    const messages = requests.at(-1)!.messages;
    expect(messages.find((message) => message.toolCalls !== undefined)!.toolCalls).toEqual([
      { id: "call-1", name: "terminal_exec", arguments: PROPOSED },
    ]);
    const reply = messages.find((message) => message.role === "tool")!;
    expect(reply.toolCallId).toBe("call-1");
    expect(JSON.parse(String(reply.content))).toMatchObject({
      approval: "edited",
      arguments: CHANGED,
      result: { exitCode: 0 },
    });
  });

  it("hides keys in the changed command exactly as in the proposed one", async () => {
    // Built at run time so that no key-shaped text is in this file.
    const secret = ["sk", "ant", "api03", "A1b2C3d4" + "E5f6G7h8I9j0K1l2M3n4O5p6"].join("-");
    const run = await edited("keys", [approvedWith({ command: "echo", args: [secret, "final"] })]);
    await run.run(
      proposing("terminal_exec", { command: "echo", args: [secret, "draft"] }).provider,
    );
    const step = run.drive.committed.find((item) => item.command[0] === "terminal_exec")!;
    expect(step.command[1]).toContain("final");
    expect(JSON.stringify(step.resultMeta)).toContain("draft");
    expect(
      JSON.stringify({
        command: step.command,
        meta: step.resultMeta,
        started: run.started,
        observed: run.observed,
      }),
    ).not.toContain(secret);
  });

  it("runs only the changed command when the host went away between the approval and the run", async () => {
    const run = await edited("before-run", ["suspend", "host went away", approvedWith(CHANGED)]);
    await run.run(proposing("terminal_exec", PROPOSED).provider);
    await run.run(proposing("terminal_exec", PROPOSED).provider).catch(() => undefined);
    expect(
      run.drive.committed.filter(
        (item) => item.command[0] === "terminal_exec" && item.status === "passed",
      ),
    ).toEqual([]);
    expect((await run.run(proposing("terminal_exec", PROPOSED).provider)).kind).toBe("completed");
    expect(existsSync(run.inWorkspace("draft/kept.txt"))).toBe(false);
    expect(run.started).toEqual([["terminal_exec", JSON.stringify(CHANGED)]]);
    expect(
      run.drive.committed.find((item) => item.command[0] === "terminal_exec")!.command[1],
    ).toBe(JSON.stringify(CHANGED));
  });

  it("records the changed command, run once, when the host went away between the run and the record", async () => {
    let away = true;
    // Each run of it leaves one more file.
    const oneMore = { args: ["-p", "final"], command: "mktemp" };
    const run = await edited("before-record", [approvedWith(oneMore)], (step) => {
      if (away && step.command[0] === "terminal_exec") throw new Error("host went away");
    });
    await run.run(proposing("terminal_exec", PROPOSED).provider).catch(() => undefined);
    expect(run.drive.committed).toEqual([]);
    away = false;
    const { provider, requests } = proposing("terminal_exec", PROPOSED);
    expect((await run.run(provider)).kind).toBe("completed");
    expect(await readdir(run.inWorkspace("final"))).toHaveLength(1);
    const step = run.drive.committed.find((item) => item.command[0] === "terminal_exec")!;
    expect(step.command).toEqual(["terminal_exec", JSON.stringify(oneMore)]);
    expect(step.resultMeta).toMatchObject({ approvalEdit: { proposed: JSON.stringify(PROPOSED) } });
    expect(step.actionHash).toBe(hashOf("terminal_exec", PROPOSED));
    expect(
      String(requests.at(-1)!.messages.find((message) => message.role === "tool")!.content),
    ).toContain('"approval":"edited"');
    const replayed = run.observed.filter((o) => o.kind === "tool.replayed");
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.target).toBeUndefined();
  });

  it("adds nothing to a call that was approved as proposed, also when the approval repeats its arguments", async () => {
    const steps: TaskStepResult[] = [];
    for (const [tenant, answer] of [
      ["plain", { status: "approved" }],
      ["same", approvedWith({ ...PROPOSED })],
    ] as const) {
      const run = await edited(tenant, [answer]);
      await run.run(proposing("terminal_exec", PROPOSED).provider);
      steps.push(run.drive.committed.find((item) => item.command[0] === "terminal_exec")!);
    }
    for (const step of steps) {
      expect(step.command).toEqual(["terminal_exec", JSON.stringify(PROPOSED)]);
      expect(step.actionHash).toBe(hashOf("terminal_exec", PROPOSED));
      expect(step.resultMeta).toBeUndefined();
    }
  });
});
