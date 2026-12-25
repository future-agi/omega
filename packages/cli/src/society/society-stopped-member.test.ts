/**
 * The user stops one member on the board while a team works on its own copies: the rest goes on and is offered on the
 * end card, the card and the answer name the stopped part, and nothing in the turn does that part.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createSocietyTreeControl,
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type ModelProvider,
} from "@omega/core";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { ChatConfirmRequest } from "../chat/types.js";
import { runSocietyChatTurn } from "./society-turn.js";

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-stopped-member-"));
  await writeFile(path.join(workspace, "a.txt"), "hello\n");
});
afterEach(() => rm(workspace, { recursive: true, force: true }));

const FILES = ["one.txt", "two.txt", "three.txt"];

/** Plans one part for each file; every other call gets a plain answer. Keeps what the joining call was asked. */
function filesModel(files: readonly string[]) {
  const seen = { plans: 0, prompts: [] as string[] };
  const provider: ModelProvider = {
    id: "files-model",
    supports: ["text"],
    async generate(request) {
      const prompt = request.messages.map((message) => JSON.stringify(message.content)).join("\n");
      seen.prompts.push(prompt);
      if (request.agent.id !== SOCIETY_GOAL_PLANNER_AGENT_ID)
        return { content: "The files the team finished are written." };
      seen.plans += 1;
      const subtasks = files.map((file, i) => ({
        id: `s${i + 1}`,
        objective: `Write ${file}`,
        role: "implement",
        dependsOn: [],
        successCriterion: `${file} is written`,
      }));
      return { content: JSON.stringify({ mode: "society", rationale: "files", subtasks }) };
    },
  };
  return { provider, seen };
}

async function writeFiles(stopped: readonly string[], files: readonly string[] = FILES) {
  const control = createSocietyTreeControl();
  const { provider, seen } = filesModel(files);
  const tasks = new Map<string, string>();
  const calls: string[] = [];
  const cards: ChatConfirmRequest[] = [];
  const turn = await runSocietyChatTurn({
    text: `Write ${files.join(", ")}`,
    provider,
    control,
    depth: 3,
    rosterSeed: false,
    memberCopies: true,
    maxConcurrentSubtasks: 3,
    workspaceRoot: workspace,
    confirmMemberCopies: async (request) => {
      cards.push(request);
      return true;
    },
    beforeMemberTask: (task) => {
      tasks.set(task.subtaskId, task.taskId);
    },
    workerExecutor: async ({ subtaskId, objective, context, signal }) => {
      const file = files.find((name) => objective.includes(name)) ?? "other.txt";
      calls.push(file);
      if (stopped.includes(file)) {
        setTimeout(() => control.stop(tasks.get(subtaskId) ?? "", "stopped"), 0);
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        });
      }
      await writeFile(path.join(context.workDirectory ?? "", file), `${file}\n`);
      return `Wrote ${file}.`;
    },
  });
  return { turn, seen, calls, cards };
}

it("names the stopped part on the end card and in the answer, applies the rest and starts nothing for it", async () => {
  const { turn, seen, calls, cards } = await writeFiles(["two.txt"]);

  expect(calls.sort()).toEqual(["one.txt", "three.txt", "two.txt"]);
  expect(seen.plans).toBe(1);
  expect(cards).toHaveLength(1);
  expect(cards[0]?.detail).toContain("Stopped by you, so not done (1)");
  expect(cards[0]?.detail).toContain("not done Write two.txt");
  expect(FILES.map((file) => existsSync(path.join(workspace, file)))).toEqual([true, false, true]);
  // A delivered answer: a turn without one is handed to the single agent, which would do the part after all.
  expect(turn.deliverable).not.toBe(false);
  expect(turn.unfinished).toMatchObject([{ part: "Write two.txt", stopped: "member" }]);
  expect(turn.text).toContain('Stopped by you, so not done (1 part):\n- "Write two.txt"');
  expect(turn.text).not.toContain("stopped early");
  // The call that writes the one answer knows it too, so that it does not say the part is done.
  expect(
    seen.prompts.some((prompt) => prompt.includes("The user stopped work while the team ran")),
  ).toBe(true);
});

it("names only the part on the board: what its member had not started is done by the others", async () => {
  const files = [...FILES, "four.txt", "five.txt", "six.txt", "seven.txt", "eight.txt"];
  const { turn, calls } = await writeFiles(["two.txt"], files);

  expect([...calls].sort()).toEqual([...files].sort());
  expect(files.filter((file) => !existsSync(path.join(workspace, file)))).toEqual(["two.txt"]);
  expect(turn.unfinished).toMatchObject([{ part: "Write two.txt", stopped: "member" }]);
  expect(turn.text).toContain("Stopped by you, so not done (1 part)");
});

it("says so when every member was stopped, and hands the work to nobody", async () => {
  const { turn, seen, calls, cards } = await writeFiles(FILES);

  expect(calls).toHaveLength(3);
  expect(seen.plans).toBe(1);
  expect(cards).toEqual([]);
  expect(turn.deliverable).not.toBe(false);
  expect(turn.text).toContain("Stopped by you, so not done (3 parts)");
});

it("says nothing about stops in a run without one", async () => {
  const { turn, cards } = await writeFiles([]);

  expect(cards[0]?.detail).not.toContain("Stopped by you");
  expect(turn.text).not.toContain("Stopped by you");
  expect(turn.unfinished).toBeUndefined();
  expect(FILES.every((file) => existsSync(path.join(workspace, file)))).toBe(true);
});
