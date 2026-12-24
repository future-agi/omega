/**
 * A society member's approval card belongs to the member: the card is withdrawn when the member is stopped (its
 * timeout or the turn), so it cannot stay queued in front of later cards, and the member's timeout pauses while
 * the card waits on the operator.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentSpec, LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import {
  askingForOwner,
  currentApprovalOwner,
  type ApprovalOwner,
} from "./approval-owner-scope.js";
import {
  createToolCapableElasticMemberRunner,
  createToolCapableSocietyMemberRunner,
  type FixedSocietyMemberRunnerInput,
  type ToolCapableMemberRuntime,
} from "../society/tool-member-runner.js";
import type { ElasticMemberRunnerInput } from "../society/elastic-turn.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const sandbox = {
  root: "/work",
  async readFile(): Promise<string> {
    return "before";
  },
  inspectCommand: () => ({ unresolved: [] }),
} as unknown as LocalSandbox;
const call: ToolApprovalRequest = {
  id: "a-lookup",
  callId: "c-lookup",
  toolName: "lookup",
  arguments: {},
  reason: "approval policy",
};

/** A gate whose card stays open until it is answered or its signal withdraws it. */
function gateWithOpenCards() {
  const cards: ChatConfirmRequest[] = [];
  const askers: (string | undefined)[] = [];
  const io = {
    confirm: (card: ChatConfirmRequest) =>
      new Promise<boolean>((resolve) => {
        cards.push(card);
        askers.push(currentApprovalOwner()?.label);
        card.signal?.addEventListener("abort", () => resolve(false), { once: true });
      }),
    stdout: { write: () => true },
  } as unknown as ChatCommandIo;
  const gate = makeChatApproveTool(
    io,
    true,
    sandbox,
    false,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    () => true,
    () => "auto",
    () => true,
  );
  return { cards, askers, gate };
}

describe("approval cards raised for a society member", () => {
  it("are withdrawn when the member stops, and pause its timeout while open", async () => {
    const { cards, gate } = gateWithOpenCards();
    const member = new AbortController();
    let held = 0;
    let resumed = 0;
    const owner: ApprovalOwner = {
      signal: member.signal,
      pauseTimeout: () => {
        held += 1;
        return () => {
          resumed += 1;
        };
      },
    };
    const decision = askingForOwner(owner, () => gate(call));
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    expect(cards[0]!.signal?.aborted).toBe(false);
    expect([held, resumed]).toEqual([1, 0]);
    member.abort(new Error("member execution timed out after 60000ms"));
    await expect(decision).resolves.toMatchObject({ approved: false });
    expect(cards[0]!.signal?.aborted).toBe(true);
    expect([held, resumed]).toEqual([1, 1]);
  });

  it("can be labelled with the member: the owner is still current where the surface is asked", async () => {
    const { askers, gate } = gateWithOpenCards();
    const member = new AbortController();
    const decision = askingForOwner(
      { signal: member.signal, label: "team member researcher" },
      () => gate(call),
    );
    await vi.waitFor(() => expect(askers).toEqual(["team member researcher"]));
    member.abort();
    await decision;
  });

  it("name the member on the line-chat card, and keep the request's own origin unset", async () => {
    let printed = "";
    const io = {
      stdinIsTty: true,
      readControlLine: async () => "deny",
      stdout: {
        write: (chunk: string) => {
          printed += chunk;
          return true;
        },
      },
    } as unknown as ChatCommandIo;
    const gate = makeChatApproveTool(
      io,
      true,
      sandbox,
      false,
      () => [],
      undefined,
      undefined,
      () => "default",
      undefined,
      () => true,
      () => "auto",
      () => true,
    );
    const member = await askingForOwner({ label: "team member researcher" }, () => gate(call));
    expect(member).toMatchObject({ approved: false });
    expect(printed).toMatch(/from[^\n]*team member researcher/);
    expect(printed).not.toMatch(/from[^\n]*foreground/);
    const memberCard = printed;
    printed = "";
    await gate(call);
    expect(printed).toMatch(/from[^\n]*foreground/);
    // Display only: the same choices and every other line, apart from who asks.
    const withoutFrom = (card: string) =>
      card
        .split("\n")
        .filter((line) => !/\bfrom\b/.test(line))
        .join("\n");
    expect(withoutFrom(memberCard)).toBe(withoutFrom(printed));
  });

  it("keep the turn's own prompt signal when no member owns them", async () => {
    const { cards, gate } = gateWithOpenCards();
    const decision = gate(call);
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    expect(cards[0]!.signal).toBeUndefined();
    void decision; // never answered: the card belongs to no member and nothing withdraws it
  });

  it("are owned by the fixed society member runner's run", async () => {
    let seen: ApprovalOwner | undefined;
    const runtime: ToolCapableMemberRuntime = {
      run: async () => {
        seen = currentApprovalOwner();
        return { content: "done" } as never;
      },
    };
    const runner = createToolCapableSocietyMemberRunner({
      runtime,
      baseAgent: { id: "m", name: "Member", model: "echo", instructions: "Act." } as AgentSpec,
      tools: [],
      sessionId: "s",
      workspaceId: "w",
    });
    const member = new AbortController();
    const pauseTimeout = () => () => undefined;
    await runner({
      subtaskId: "inspect",
      objective: "Inspect",
      assignee: "agent-2-researcher",
      societyId: "soc",
      meshInbox: "",
      context: {
        subtask: { id: "inspect", role: "explore", successCriterion: "inspected", dependsOn: [] },
        dependencyContext: "",
        recalledMemory: "",
        adoptedCapabilities: "",
      },
      signal: member.signal,
      pauseTimeout,
    } as unknown as FixedSocietyMemberRunnerInput);
    expect(seen?.signal).toBe(member.signal);
    expect(seen?.pauseTimeout).toBe(pauseTimeout);
    // The card names the member by its role, not "foreground" and not the engine's instance id.
    expect(seen?.label).toBe("team member researcher");
    expect(currentApprovalOwner()).toBeUndefined();
  });

  it("are labelled as a team member by the elastic member runner's run", async () => {
    let seen: ApprovalOwner | undefined;
    const runtime: ToolCapableMemberRuntime = {
      run: async () => {
        seen = currentApprovalOwner();
        return { content: "done", toolResults: [] } as never;
      },
    };
    const runner = createToolCapableElasticMemberRunner({
      runtime,
      baseAgent: { id: "m", name: "Member", model: "echo", instructions: "Act." } as AgentSpec,
      tools: [],
      sessionId: "s",
      workspaceId: "w",
    });
    await runner({
      question: "Why?",
      unit: { id: "u0", subtask: "Look into it" },
    } as ElasticMemberRunnerInput);
    expect(seen?.label).toBe("team member");
    expect(currentApprovalOwner()).toBeUndefined();
  });
});
