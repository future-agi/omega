// Several steps of one reply that each wait for a person: what a step returned after its approval, good or bad, is kept,
// the next approval goes on from there, and no step runs twice. Every answer comes to a new runtime, as after a restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "./index.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type RuntimePendingToolTurn } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject, ModelProvider, ToolApprovalDecision } from "./types.js";

const WAITING = "Waiting for a person.";
const GONE = "ENOENT: no such file or directory, unlink 'old/QG-301.txt'";
const inputSchema: JsonObject = { type: "object", properties: { path: { type: "string" } } };
const YES: ToolApprovalDecision = { approved: true };
const NO: ToolApprovalDecision = { approved: false, reason: "Not this one." };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "omega-two-approvals-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** One reply with these steps (`delete` fails, `write` is good); each start of `go` is a new process over the same files. */
function reply(steps: readonly ("delete" | "write")[]) {
  const ran: string[] = [];
  const answers = new Map<string, ToolApprovalDecision>();
  const toolCalls = steps.map((step, index) => ({
    id: `call-${index + 1}`,
    name: `file_${step}`,
    arguments: { path: `${index + 1}.txt` },
  }));
  let pending: RuntimePendingToolTurn | undefined;
  let read: string[] = [];
  let modelCalls = 0;
  const go = async (fromStart = false) => {
    const provider: ModelProvider = {
      id: "stub",
      supports: ["text"],
      generate: async ({ messages }) => {
        modelCalls += 1;
        read = messages.filter(({ role }) => role === "tool").map(({ content }) => String(content));
        return read.length > 0 ? { content: "Done." } : { content: "", toolCalls };
      },
    };
    const tools = new ToolRegistry();
    for (const step of ["delete", "write"] as const)
      tools.register(
        defineTool({
          name: `file_${step}`,
          description: "Change a file.",
          inputSchema,
          async execute(args) {
            ran.push(`${step} ${String((args as JsonObject)["path"])}`);
            if (step === "delete") throw new Error(GONE);
            return "written";
          },
        }),
      );
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      approvalRequired: () => "Ask first.",
      approveTool: ({ callId }) => {
        const answer = answers.get(callId);
        if (answer === undefined) throw new Error(WAITING);
        return answer;
      },
    });
    const spec: AgentSpec = {
      id: "stub-agent",
      name: "Stub",
      model: "stub",
      instructions: "Help.",
      tools: ["file_delete", "file_write"],
      sandbox: { mode: "none" },
    };
    const store: OmegaDurableTaskJournalStore = new FileOmegaDurableTaskJournalStore(
      join(dir, "journal.json"),
    );
    return await runtime.run(
      spec,
      { input: "Go.", sessionId: "s1" },
      {
        journal: { store, runId: "task-1" },
        onToolApprovalPending: (turn) => {
          pending = JSON.parse(JSON.stringify(turn)) as RuntimePendingToolTurn;
        },
        ...(pending !== undefined && !fromStart ? { pendingToolTurn: pending } : {}),
      },
    );
  };
  return {
    ran,
    answers,
    go,
    read: () =>
      read.map((text) =>
        text.includes(GONE)
          ? "gone"
          : text.includes("Not this one.")
            ? "refused"
            : text.includes("written")
              ? "written"
              : text,
      ),
    modelCalls: () => modelCalls,
  };
}

/** Answers the steps one after the other, each in a process of its own; what the last one ends with. */
async function answerInTurn(
  world: ReturnType<typeof reply>,
  decisions: readonly ToolApprovalDecision[],
  fromStart = false,
) {
  await expect(world.go()).rejects.toThrow(WAITING);
  for (const [index, decision] of decisions.entries()) {
    world.answers.set(`call-${index + 1}`, decision);
    if (index < decisions.length - 1) await expect(world.go(fromStart)).rejects.toThrow(WAITING);
  }
  return (await world.go(fromStart)).content;
}

describe("several steps of one reply that each wait for a person", () => {
  it("goes on to the second after the first failed behind its own approval", async () => {
    const world = reply(["delete", "write"]);
    expect(await answerInTurn(world, [YES, YES])).toBe("Done.");
    expect(world.ran).toEqual(["delete 1.txt", "write 2.txt"]);
    expect(world.read()).toEqual(["gone", "written"]);
    expect(world.modelCalls()).toBe(2);
  });

  it("does the same with both answers there at once", async () => {
    const world = reply(["delete", "write"]);
    await expect(world.go()).rejects.toThrow(WAITING);
    world.answers.set("call-1", YES).set("call-2", YES);
    expect((await world.go()).content).toBe("Done.");
    expect(world.ran).toEqual(["delete 1.txt", "write 2.txt"]);
  });

  it.each([
    [
      ["delete", "write", "write"],
      ["gone", "written", "written"],
    ],
    [
      ["write", "delete", "write"],
      ["written", "gone", "written"],
    ],
    [
      ["delete", "delete", "write"],
      ["gone", "gone", "written"],
    ],
    [
      ["write", "write", "delete"],
      ["written", "written", "gone"],
    ],
  ] as const)("goes on through three steps: %j", async (steps, read) => {
    const world = reply(steps);
    expect(await answerInTurn(world, [YES, YES, YES])).toBe("Done.");
    expect(world.ran).toEqual(steps.map((step, index) => `${step} ${index + 1}.txt`));
    expect(world.read()).toEqual(read);
  });

  it.each([
    ["the first", [NO, YES], ["write 2.txt"], ["refused", "written"]],
    ["the second, after the first failed", [YES, NO], ["delete 1.txt"], ["gone", "refused"]],
    ["both", [NO, NO], [], ["refused", "refused"]],
  ] as const)("goes on when a person refuses %s", async (_which, decisions, ran, read) => {
    const world = reply(["delete", "write"]);
    expect(await answerInTurn(world, decisions)).toBe("Done.");
    expect(world.ran).toEqual(ran);
    expect(world.read()).toEqual(read);
  });

  it("does the same when the run begins again without the waiting reply", async () => {
    const world = reply(["delete", "write", "write"]);
    expect(await answerInTurn(world, [YES, YES, YES], true)).toBe("Done.");
    expect(world.ran).toEqual(["delete 1.txt", "write 2.txt", "write 3.txt"]);
  });

  it("runs nothing again when an answer comes a second time", async () => {
    const world = reply(["delete", "write"]);
    await expect(world.go()).rejects.toThrow(WAITING);
    world.answers.set("call-1", YES);
    for (let again = 0; again < 3; again += 1) await expect(world.go()).rejects.toThrow(WAITING);
    expect(world.ran).toEqual(["delete 1.txt"]);
    world.answers.set("call-2", YES);
    for (let again = 0; again < 2; again += 1) expect((await world.go()).content).toBe("Done.");
    expect(world.ran).toEqual(["delete 1.txt", "write 2.txt"]);
  });
});
