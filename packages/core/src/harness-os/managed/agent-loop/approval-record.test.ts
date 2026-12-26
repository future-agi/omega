/**
 * What the record of a run says about a call a person decided on: real loop, real tools, real processes, a scripted model.
 * A person can change a call before it runs, or answer in its place. The step then holds what ran, and that somebody
 * decided so.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { JsonObject, ModelProvider, ModelResponse, ToolResult } from "../../../index.js";
import { createCorePersonalTools } from "../../../personal-tools.js";
import { approvalActionHash } from "../approval-action.js";
import type { ApprovalOutcome, ManagedToolCallActionBinding } from "../types.js";
import { managedToolCommand } from "./activity.js";
import {
  APPROVAL_STEP_META_KEY,
  approvalStepMeta,
  withApprovalStepMeta,
} from "./approval-step-meta.js";
import type { ManagedRuntimeObservation } from "./observations.js";
import { cleanupRealDrives, realLocalDrive } from "./real-drive.fixture.js";

afterEach(cleanupRealDrives);

const SLOW = { timeout: 60_000 };
const ASK = { mode: "always" as const, reason: "The person wants to see each call first." };
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const TOOLS = new Set(["file_write", "terminal_exec"]);
const askedTools = () =>
  createCorePersonalTools({
    terminalApproval: ASK,
    fileWriteApproval: ASK,
    fileDeleteApproval: ASK,
  }).filter((tool) => TOOLS.has(tool.name));

/** A command that prints its last argument, on every system. */
const say = (words: string): JsonObject => ({
  command: process.execPath,
  args: ["-p", "process.argv.at(-1)", words],
});
const hashOf = (toolName: string, args: JsonObject) =>
  approvalActionHash(
    { command: toolName, args: [] },
    { kind: "tool_call", toolName, arguments: args },
  );

function scripted(turns: readonly Partial<ModelResponse>[]): ModelProvider {
  let index = 0;
  return {
    id: "approval-record-scripted",
    supports: ["text"],
    async generate() {
      const turn = turns[Math.min(index, turns.length - 1)]!;
      index += 1;
      return { content: "", usage, ...turn } as ModelResponse;
    },
  };
}
const calls = (
  ...made: [id: string, name: string, args: JsonObject][]
): Partial<ModelResponse> => ({
  toolCalls: made.map(([id, name, args]) => ({ id, name, arguments: args })),
});
const DONE = { content: "Done." };

/** A drive whose approvals are answered by `decide`, with what was asked. */
async function drive(
  tenant: string,
  decide: (asked: ManagedToolCallActionBinding, count: number) => ApprovalOutcome,
) {
  const asked: ManagedToolCallActionBinding[] = [];
  const run = await realLocalDrive({
    tenant,
    goal: "Say where the truck goes.",
    requestApproval: async (_step, _index, action) => {
      asked.push(action as ManagedToolCallActionBinding);
      return decide(action as ManagedToolCallActionBinding, asked.length);
    },
  });
  return {
    ...run,
    asked,
    go: (turns: readonly Partial<ModelResponse>[], options = {}) =>
      run.run(scripted(turns), { buildTools: askedTools, ...options }),
  };
}
/** Nobody has answered yet: the run stops here and goes on in a later drive. */
const nobodyYet: ApprovalOutcome = {
  status: "suspend",
  request: {
    id: "later",
    taskId: "task",
    agentId: "agent",
    stepIndex: 0,
    command: ["terminal_exec"],
    reason: "Asked.",
    requestedAt: "2026-01-01T00:00:00.000Z",
    approvers: [],
  },
};
const said = (step: { readonly outputTail?: { readonly stdout?: string } } | undefined) =>
  step?.outputTail?.stdout ?? "";

describe("the record of a call a person changed", SLOW, () => {
  it("holds the command that ran, the one that was asked for, and who changed it", async () => {
    const one = await drive("changed", () => ({
      status: "approved",
      arguments: say("dock 5"),
      reviewerId: "ann",
    }));
    expect((await one.go([calls(["c1", "terminal_exec", say("dock 2")]), DONE])).kind).toBe(
      "completed",
    );
    const [step] = one.committed;
    expect(said(step)).toContain("dock 5");
    expect(step?.command).toEqual(managedToolCommand("terminal_exec", say("dock 5")));
    expect(step).toMatchObject({ status: "passed", exitCode: 0 });
    expect(step?.resultMeta?.[APPROVAL_STEP_META_KEY]).toEqual({
      decision: "changed",
      asked: managedToolCommand("terminal_exec", say("dock 2"))[1],
      changedKeys: ["args"],
      reviewerId: "ann",
    });
  });

  it("keeps the hash of the call that was asked for, so that a later yes to the changed command itself is not counted as used up", async () => {
    const usedUp: number[] = [];
    const one = await drive("hash", (asked, count) => {
      usedUp.push(
        one.committed.filter((step) => step.actionHash === hashOf(asked.toolName, asked.arguments))
          .length,
      );
      return count === 1
        ? { status: "approved", arguments: say("dock 5") }
        : { status: "approved" };
    });
    await one.go([
      calls(["c1", "terminal_exec", say("dock 2")]),
      calls(["c2", "terminal_exec", say("dock 5")]),
      DONE,
    ]);
    expect(one.committed.map((step) => step.actionHash)).toEqual(
      [say("dock 2"), say("dock 5")].map((args) => hashOf("terminal_exec", args)),
    );
    expect(usedUp).toEqual([0, 0]);
    expect(one.committed.map((step) => said(step).trim())).toEqual(
      ["dock 5", "dock 5"].map((words) => expect.stringContaining(words)),
    );
  });

  it("takes the file from the place it was written to", async () => {
    const one = await drive("file", () => ({
      status: "approved",
      arguments: { path: "docks/five.txt", content: "Truck 12" },
      reviewerId: "ann",
    }));
    await one.go([calls(["c1", "file_write", { path: "two.txt", content: "Truck 12" }]), DONE]);
    expect(existsSync(path.join(one.workspace.rootDir, "docks/five.txt"))).toBe(true);
    expect(one.committed).toHaveLength(1);
    expect(one.committed[0]?.artifactRefs.map((ref) => ref.metadata?.["relativePath"])).toEqual([
      "docks/five.txt",
    ]);
    expect(one.committed[0]).toMatchObject({
      status: "passed",
      receiptStatus: "passed",
      command: managedToolCommand("file_write", { path: "docks/five.txt", content: "Truck 12" }),
    });
  });

  it("is the same when the run stopped for the second call of the turn and went on later", async () => {
    let later = false;
    const one = await drive("resumed", (asked) =>
      JSON.stringify(asked.arguments).includes("dock 2")
        ? { status: "approved", arguments: say("dock 5"), reviewerId: "ann" }
        : later
          ? { status: "approved" }
          : nobodyYet,
    );
    const turn = calls(
      ["c1", "terminal_exec", say("dock 2")],
      ["c2", "terminal_exec", say("gate B")],
    );
    expect(await one.go([turn, DONE])).toMatchObject({ kind: "awaiting_approval" });
    expect(one.committed).toEqual([]);
    later = true;
    expect((await one.go([DONE])).kind).toBe("completed");
    expect(
      one.asked.filter((asked) => JSON.stringify(asked.arguments).includes("dock 2")),
    ).toHaveLength(1);
    expect(one.committed.map((step) => step.command)).toEqual(
      [say("dock 5"), say("gate B")].map((args) => managedToolCommand("terminal_exec", args)),
    );
    expect(one.committed[0]?.actionHash).toBe(hashOf("terminal_exec", say("dock 2")));
    expect(one.committed[0]?.resultMeta?.[APPROVAL_STEP_META_KEY]).toMatchObject({
      decision: "changed",
      changedKeys: ["args"],
      reviewerId: "ann",
    });
    expect(one.committed[1]?.resultMeta?.[APPROVAL_STEP_META_KEY]).toBeUndefined();
  });

  it("names the changed call in the live row of the running command", async () => {
    const seen: ManagedRuntimeObservation[] = [];
    const one = await drive("live", () => ({ status: "approved", arguments: say("dock 5") }));
    await one.go([calls(["c1", "terminal_exec", say("dock 2")]), DONE], {
      observations: {
        sink: {
          record: (row: ManagedRuntimeObservation) => {
            seen.push(row);
          },
        },
      },
    });
    const targets = seen
      .filter((row) => row.kind === "tool.started" || row.kind === "tool.finished")
      .map((row) => row.target ?? "");
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(target).toContain("dock 5");
  });
});

describe("the record of a call a person answered", SLOW, () => {
  it("says that nothing ran, and who answered", async () => {
    const one = await drive("answered", () => ({
      status: "responded",
      response: "It is dock 5.",
      reviewerId: "ann",
    }));
    await one.go([calls(["c1", "terminal_exec", say("dock 2")]), DONE]);
    expect(one.committed).toHaveLength(1);
    expect(one.committed[0]?.command).toEqual(managedToolCommand("terminal_exec", say("dock 2")));
    expect(one.committed[0]?.resultMeta?.[APPROVAL_STEP_META_KEY]).toEqual({
      decision: "answered",
      ran: false,
      reviewerId: "ann",
    });
    const told = one.memory
      .map((row) => row.text ?? "")
      .filter((text) => text.includes("terminal_exec"));
    expect(told).toEqual([
      "tool terminal_exec (step 0): did not run, a person answered it instead",
    ]);
  });

  it("still names who answered when the run stopped for the second call of the turn and went on later", async () => {
    let later = false;
    const one = await drive("answered-later", (asked) =>
      JSON.stringify(asked.arguments).includes("dock 2")
        ? { status: "responded", response: "It is dock 5.", reviewerId: "ann" }
        : later
          ? { status: "approved" }
          : nobodyYet,
    );
    expect(
      (
        await one.go([
          calls(["c1", "terminal_exec", say("dock 2")], ["c2", "terminal_exec", say("gate B")]),
          DONE,
        ])
      ).kind,
    ).toBe("awaiting_approval");
    later = true;
    await one.go([DONE]);
    expect(one.committed).toHaveLength(2);
    expect(one.committed[0]?.resultMeta?.[APPROVAL_STEP_META_KEY]).toEqual({
      decision: "answered",
      ran: false,
      reviewerId: "ann",
    });
  });
});

describe("the record of any other call", () => {
  const call = { id: "c1", name: "terminal_exec", arguments: say("dock 2") };
  const result = (metadata: JsonObject): ToolResult => ({
    id: "c1",
    name: "terminal_exec",
    ok: true,
    content: {},
    metadata,
  });

  it("has no word about an approval when it ran as it was asked for", SLOW, async () => {
    const one = await drive("plain", () => ({ status: "approved", reviewerId: "ann" }));
    await one.go([calls(["c1", "terminal_exec", say("dock 2")]), DONE]);
    expect(one.committed[0]?.command).toEqual(managedToolCommand("terminal_exec", say("dock 2")));
    expect(one.committed[0]?.resultMeta).toBeUndefined();
  });

  it("has none when the tool's result carries no metadata", () => {
    expect(
      approvalStepMeta(call, { id: "c1", name: "terminal_exec", ok: true, content: {} }),
    ).toBeUndefined();
  });

  it("does not say that a person changed what a guardrail changed", () => {
    expect(
      approvalStepMeta(
        call,
        result({
          approval: {
            required: true,
            approved: true,
            argumentsEdited: true,
            changedArgumentKeys: [],
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("names nobody when the host did not say who decided", () => {
    const changed = {
      required: true,
      approved: true,
      argumentsEdited: true,
      changedArgumentKeys: ["args"],
      reviewerId: "managed-agent",
    };
    expect(approvalStepMeta(call, result({ approval: changed }))).not.toHaveProperty("reviewerId");
  });

  it("keeps a tool's own descriptor, without a word of the tool about approvals", () => {
    const own = { id: "d1", kind: "report" };
    expect(withApprovalStepMeta(own, undefined)).toBe(own);
    expect(
      withApprovalStepMeta(
        { ...own, [APPROVAL_STEP_META_KEY]: { decision: "changed" } },
        undefined,
      ),
    ).toEqual(own);
    expect(
      withApprovalStepMeta({ [APPROVAL_STEP_META_KEY]: { decision: "changed" } }, undefined),
    ).toBeUndefined();
    expect(withApprovalStepMeta(own, { decision: "answered", ran: false })).toEqual({
      ...own,
      [APPROVAL_STEP_META_KEY]: { decision: "answered", ran: false },
    });
  });
});
