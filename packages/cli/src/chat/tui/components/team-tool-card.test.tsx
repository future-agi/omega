import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { LocalSandbox, ToolAnnotations } from "@omega/core";
import { makeChatApproveTool } from "../../approval-gate.js";
import { forgedToolTestApprovalRequest } from "../../forged-tool-test-approval.js";
import { forgedToolAnnotations } from "../../forged-tools.js";
import type { ChatCommandIo, ChatConfirmRequest } from "../../types.js";
import { defaultTuiTheme } from "../theme.js";
import { approvalShortHeadline } from "./approval-card-text.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

/** The card of a tool the team wrote: the gate marks it, and the card says so in plain words. */
const sandbox = {
  root: "/work",
  inspectCommand: () => ({ unresolved: [] }),
} as unknown as LocalSandbox;
type Call = Parameters<ReturnType<typeof makeChatApproveTool>>[0];
async function cardOf(call: Call): Promise<ChatConfirmRequest> {
  const cards: ChatConfirmRequest[] = [];
  const io = {
    confirm: async (card: ChatConfirmRequest) => {
      cards.push(card);
      return false;
    },
    stdout: { write: () => true },
  } as unknown as ChatCommandIo;
  await makeChatApproveTool(
    io,
    true,
    sandbox,
    false,
    () => [],
    undefined,
    undefined,
    () => "default",
  )(call);
  expect(cards).toHaveLength(1);
  return cards[0]!;
}
const call = (annotations: ToolAnnotations): Call => ({
  id: "a",
  callId: "c",
  toolName: "sum_pair",
  arguments: { a: 1, b: 2 },
  reason: "policy",
  risk: "high",
  annotations,
});
const frameOf = (card: ChatConfirmRequest): string =>
  render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={{ id: "a", ...card, risk: card.risk }}
      onDecide={() => {}}
    />,
  ).lastFrame() ?? "";

describe("the approval card of a tool the team wrote", () => {
  it("says so for a call and for its first tests, and never calls it a command", async () => {
    const tests = forgedToolTestApprovalRequest(
      { name: "sum_pair", description: "Adds.", code: "function run(i){ return i.a + i.b; }" },
      2,
    );
    for (const request of [call(forgedToolAnnotations("sum_pair")), tests]) {
      const card = await cardOf(request);
      expect(card.kind).toBe("team-tool");
      const frame = frameOf(card);
      expect(frame).toContain("Omega wants to run a tool your team wrote");
      expect(frame).toContain("sum_pair");
      expect(frame).not.toContain("run this command");
    }
    expect(approvalShortHeadline("team-tool")).toBe("Tool your team wrote");
  });
  it("is not given to another tool, nor to an imported one that claims to be the team's", async () => {
    const { metadata, ...rest } = forgedToolAnnotations("sum_pair");
    const mine = { ...rest, metadata: { forged: true } };
    const imported = {
      ...rest,
      metadata: metadata!,
      provenance: { kind: "mcp", source: "srv" },
    } as ToolAnnotations;
    for (const annotations of [mine, imported]) {
      const card = await cardOf(call(annotations));
      expect(card.kind).toBeUndefined();
      expect(frameOf(card)).toContain("Omega wants to run this command");
    }
  });
});
