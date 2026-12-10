import { StudioClientError, type StudioInterrupt } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import {
  channelTeamsText,
  CHANNEL_WHO_MAY_DECIDE_NONE, channelApprovalDecidedText, channelApprovalNotAllowed, channelApprovalPrompt, channelApprovalRecord,
  channelDecisionReason, channelDisplayName, channelWhoMayDecide
} from "./channel-approval-text.js";
import { CHANNEL_DENIED, CHANNEL_REJECTED } from "./channel-send.js";

const view = { title: "Approve Send email", detail: "Needs a human. Deny stops the run.", allowed: ["approve", "deny"] as const };
const interrupt: StudioInterrupt = {
  id: "interrupt-1", runId: "run-1", threadId: "thread-1", entryId: "greet", workflowId: "workflow", kind: "approval", nodeId: "review",
  label: "Review change", key: "approval-key", checkpointId: "checkpoint-1", reason: "Confirm the change", input: null, answerSchema: null,
  breakpoint: null, decisions: ["approve", "reject"], status: "pending", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  expiresAt: null, resolution: null
} as StudioInterrupt;

describe("channel approval prompt", () => {
  it("shows the title, the detail, the allowed choices and who may decide", () => {
    const prompt = channelApprovalPrompt(view, ["<@U-one>", "<@U-two>"], 2900, { deny: "Reject" });
    expect(prompt.body).toBe("Approve Send email\nNeeds a human. Deny stops the run.\nChoices: Approve or Reject");
    expect(prompt.who).toBe("Who may decide: <@U-one>, <@U-two>");
    expect(prompt.text).toBe(`${prompt.body}\n${prompt.who}`);
  });

  it("labels the record's decisions by default and leaves out an absent detail", () => {
    const prompt = channelApprovalPrompt({ title: "Run deploy", allowed: ["approve", "deny", "edit", "respond"] }, ["Ada"], 1000);
    expect(prompt.body).toBe("Run deploy\nChoices: Approve, Deny, Edit or Respond");
    expect(prompt.who).toBe("Who may decide: Ada");
  });

  it("says no one in the channel may decide when the approver list is empty", () => {
    expect(channelWhoMayDecide([])).toBe(`Who may decide: ${CHANNEL_WHO_MAY_DECIDE_NONE}`);
    expect(CHANNEL_WHO_MAY_DECIDE_NONE).toBe("no one in this channel; decide in Studio");
  });

  it("names at most ten deciders and counts the rest", () => {
    const names = Array.from({ length: 13 }, (_, index) => `user-${index + 1}`);
    expect(channelWhoMayDecide(names)).toBe(`Who may decide: ${names.slice(0, 10).join(", ")} and 3 more`);
  });

  it("fits the limit by shortening the detail, keeping the title, the choices and who may decide", () => {
    const long = { ...view, detail: "x".repeat(5000) };
    const prompt = channelApprovalPrompt(long, ["Ada"], 300);
    expect([...prompt.text].length).toBeLessThanOrEqual(300);
    expect(prompt.text.startsWith("Approve Send email\nxxx")).toBe(true);
    expect(prompt.text).toContain("…\nChoices: Approve or Deny\nWho may decide: Ada");
  });

  it("renders a Studio interrupt through the approval record", () => {
    const record = channelApprovalRecord(interrupt, ["aad-one"], "teams");
    expect(record).toMatchObject({ id: "interrupt-1", kind: "interrupt", title: "Approve Review change", allowed: ["approve", "deny"],
      whoMayDecide: { approvers: ["aad-one"], channel: "teams" } });
    expect(record.detail).toContain("Confirm the change");
  });
});

describe("channel approval outcome", () => {
  it("says who approved or denied, with the reason when there is one", () => {
    expect(channelApprovalDecidedText("approve", "<@U-two>")).toBe("Approved by <@U-two>");
    expect(channelApprovalDecidedText("reject", "Ada")).toBe("Denied by Ada");
    expect(channelApprovalDecidedText("deny", "Ada", "Wrong recipient")).toBe("Denied by Ada: Wrong recipient");
  });

  it("gives the uniform upstream reason", () => {
    expect(channelDecisionReason("Slack", "reject", "<@U-two>")).toBe("Denied in Slack by <@U-two>");
    expect(channelDecisionReason("Gmail", "approve", "ada@example.com")).toBe("Approved in Gmail by ada@example.com");
  });

  it("keeps a display name to one short printable line", () => {
    expect(channelDisplayName("  Ada\n\u0000Lovelace\t ", "a team member")).toBe("Ada Lovelace");
    expect(channelDisplayName("", "15551234567")).toBe("15551234567");
    expect(channelDisplayName(42, "fallback")).toBe("fallback");
    expect([...channelDisplayName("é".repeat(100), "x")]).toHaveLength(64);
  });

  it("recognises only a serve approval_not_allowed refusal", () => {
    expect(channelApprovalNotAllowed(new StudioClientError(403, "approval_not_allowed", "Not allowed"))).toBe(true);
    expect(channelApprovalNotAllowed(new StudioClientError(403, "forbidden", "Denied"))).toBe(false);
    expect(channelApprovalNotAllowed(new StudioClientError(409, "approval_not_allowed", "Conflict"))).toBe(false);
    expect(channelApprovalNotAllowed(new Error("approval_not_allowed"))).toBe(false);
  });

  it("adds the denied run text beside the existing rejected one", () => {
    expect(CHANNEL_DENIED).toBe("Denied; the run did not continue.");
    expect(CHANNEL_REJECTED).toBe("Rejected; the run did not continue.");
  });
});

describe("channel approval plain text (r3)", () => {
  it("channelTeamsText backslash-escapes Teams markdown so it shows as typed", () => {
    expect(channelTeamsText("[a](b) *c* _d_ `e` <at>f</at> \\ g")).toBe("\\[a\\]\\(b\\) \\*c\\* \\_d\\_ \\`e\\` \\<at>f\\</at> \\\\ g");
    expect(channelTeamsText("Approved by aad-one.")).toBe("Approved by aad-one.");
  });
});
