import { describe, expect, it, vi } from "vitest";
import { requestChatConfirmation } from "./approval-gate.js";
import { laneApprovalChannel } from "./background-runtime.js";
import {
  askingAsLane,
  laneLocalApprovalGrant,
  type LaneApprovalScope,
} from "./lane-approval-origin.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

const invalidChoice = "Denied: no valid choice entered. The action did not run.";
const laneOrigin = "background lane bg-1 · Reader";
const cards = [
  {
    surface: "foreground",
    command: 'continue_background_task id="bg-1" message="Review fixture notes"',
    risk: "high",
  },
  {
    surface: "lane",
    command: "curl https://fixture.invalid/notes.txt",
    risk: "moderate",
    factor: "network_fetch",
  },
] as const;

async function answerCard(
  card: (typeof cards)[number],
  answer: string | undefined,
  onceOnly = false,
  reads = 1,
) {
  const output: string[] = [];
  const readControlLine = vi.fn(async () => answer);
  const runAction = vi.fn();
  const grant = vi.fn();
  const io: ChatCommandIo = {
    readControlLine,
    stdout: {
      write: (chunk: string) => {
        output.push(chunk);
        return true;
      },
    },
  };
  const lane: LaneApprovalScope = {
    io,
    isTty: true,
    confirm: (confirm) => laneApprovalChannel({ confirm }, laneOrigin).io.confirm!,
    answers: new SessionToolApprovals(),
    orchestration: { approved: false },
    grants: new WeakSet(),
  };
  const approved = await askingAsLane(card.surface === "lane" ? lane : undefined, async () => {
    const request: ChatConfirmRequest = {
      ...card,
      ...(onceOnly
        ? { grants: [] }
        : { grants: ["session"], onApprovalScope: laneLocalApprovalGrant(grant) }),
    };
    const decision = await requestChatConfirmation(io, true, request);
    if (decision) runAction(); // Inert stand-in: no command, provider, or network call.
    return decision;
  });

  const rendered = output.join("");
  expect(readControlLine).toHaveBeenCalledTimes(reads);
  expect(rendered.split(card.command)).toHaveLength(2);
  expect(rendered).toMatch(new RegExp(`risk\\s*:\\s*${card.risk}`));
  if (card.surface === "lane") {
    expect(rendered).toContain(laneOrigin);
    expect(rendered).toContain(card.factor);
  }
  const choices = onceOnly ? "[o] once / [d] deny" : "[o] once / [s] session / [d] deny";
  expect(rendered).toContain(`Choice: ${choices} (default: deny)`);
  return { approved, runAction, grant, lines: rendered.split(/\r?\n/).map((line) => line.trim()) };
}

describe.each(cards)("$surface quick-pick line card", (card) => {
  // The answers arrive at once here, before anybody could have read the question.
  it.each(["y", "yes", "ok", "1"])("asks again for %j that came before the question could be read, and then denies", async (answer) => {
    const result = await answerCard(card, answer, false, 2);
    expect.soft(result.approved).toBe(false);
    expect.soft(result.runAction).not.toHaveBeenCalled();
    expect.soft(result.grant).not.toHaveBeenCalled();
    expect(result.lines.filter((line) => line === invalidChoice)).toEqual([invalidChoice]);
  });

  it.each(["n", "no"])("takes %j as the no it is", async (answer) => {
    const result = await answerCard(card, answer);
    expect.soft(result.approved).toBe(false);
    expect.soft(result.runAction).not.toHaveBeenCalled();
    expect(result.lines).not.toContain(invalidChoice);
  });

  // A wrong key or word is asked for once more. "approve" is a yes in other words than the question knows, and is asked for twice.
  it.each([
    ["approve", 3], ["a", 2], ["always", 2], ["yy", 2], ["3", 2],
    ["", 1], [undefined, 1], ["unlisted input", 1], ["yes but not that one", 1],
  ])(
    "denies the unlisted answer %j without running the action",
    async (answer, reads) => {
      const result = await answerCard(card, answer, false, reads);
      expect.soft(result.approved).toBe(false);
      expect.soft(result.runAction).not.toHaveBeenCalled();
      expect.soft(result.grant).not.toHaveBeenCalled();
      expect(result.lines.filter((line) => line === invalidChoice)).toEqual([invalidChoice]);
    },
  );

  it.each([
    { answer: "o", approved: true, session: false },
    { answer: "once", approved: true, session: false },
    { answer: "s", approved: true, session: true },
    { answer: "session", approved: true, session: true },
    { answer: "d", approved: false, session: false },
    { answer: "deny", approved: false, session: false },
  ])("keeps the meaning of the listed answer $answer", async ({ answer, approved, session }) => {
    const result = await answerCard(card, answer);
    expect(result.approved).toBe(approved);
    expect(result.runAction).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(result.grant.mock.calls).toEqual(session ? [["session"]] : []);
    expect(result.lines).not.toContain(invalidChoice);
  });

  it.each(["s", "session"])("rejects %j on a once-only card", async (answer) => {
    const result = await answerCard(card, answer, true, 3);
    expect.soft(result.approved).toBe(false);
    expect.soft(result.runAction).not.toHaveBeenCalled();
    expect.soft(result.grant).not.toHaveBeenCalled();
    expect(result.lines.filter((line) => line === invalidChoice)).toEqual([invalidChoice]);
  });
});
