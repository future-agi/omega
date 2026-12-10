import { describe, expect, it } from "vitest";
import { MCP_APPROVAL_REASON_MAX, cleanMcpApprovalReason } from "./mcp-approval-reason.js";

const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const MARKER = "…";

describe("the cleaned reason of a remote MCP approval denial", () => {
  it("ends with a visible marker when it is cut at the cap", () => {
    const cleaned = cleanMcpApprovalReason("x".repeat(300));
    expect(cleaned).toBeDefined();
    expect(cleaned!.endsWith(MARKER)).toBe(true);
    expect(cleaned!.startsWith("x".repeat(50))).toBe(true);
  });

  it("stays within the cap in UTF-16 units, marker included", () => {
    for (const length of [MCP_APPROVAL_REASON_MAX + 1, 300, 10_000]) {
      const cleaned = cleanMcpApprovalReason("y".repeat(length));
      expect(cleaned!.length).toBeLessThanOrEqual(MCP_APPROVAL_REASON_MAX);
      expect(cleaned!.endsWith(MARKER)).toBe(true);
    }
  });

  it("adds no marker to a reason at or under the cap", () => {
    expect(cleanMcpApprovalReason("z".repeat(MCP_APPROVAL_REASON_MAX))).toBe("z".repeat(MCP_APPROVAL_REASON_MAX));
    expect(cleanMcpApprovalReason("z".repeat(MCP_APPROVAL_REASON_MAX - 1))).toBe("z".repeat(MCP_APPROVAL_REASON_MAX - 1));
    expect(cleanMcpApprovalReason("billing tools are off limits")).toBe("billing tools are off limits");
  });

  it("does not split a character when the cut falls inside a surrogate pair", () => {
    for (const lead of ["", "a"]) {
      const cleaned = cleanMcpApprovalReason(`${lead}${"\u{1F600}".repeat(150)}`)!;
      expect(cleaned.length).toBeLessThanOrEqual(MCP_APPROVAL_REASON_MAX);
      expect(cleaned.endsWith(MARKER)).toBe(true);
      const body = cleaned.slice(0, -MARKER.length);
      expect(body.replace(/^a/u, "")).toBe("\u{1F600}".repeat([...body.replace(/^a/u, "")].length));
      expect(body).not.toMatch(/[\ud800-\udbff]$/u);
    }
  });

  it("redacts a secret that straddles the cut, because screening runs before the cut", () => {
    for (const lead of [150, 170, 185, 190, 195]) {
      const cleaned = cleanMcpApprovalReason(`${"w".repeat(lead)} ${SECRET} ${"v".repeat(300)}`)!;
      expect(cleaned.length).toBeLessThanOrEqual(MCP_APPROVAL_REASON_MAX);
      expect(cleaned.endsWith(MARKER)).toBe(true);
      expect(cleaned).not.toContain(SECRET.slice(0, 12));
      expect(cleaned).not.toContain(SECRET.slice(-12));
    }
  });

  it("deletes format characters and maps control characters before it counts the length", () => {
    const cleaned = cleanMcpApprovalReason(`a\u200b${"b".repeat(250)}\nc`)!;
    expect(cleaned.includes("\u200b")).toBe(false);
    expect(cleaned.includes("\n")).toBe(false);
    expect(cleaned.length).toBeLessThanOrEqual(MCP_APPROVAL_REASON_MAX);
    expect(cleaned.endsWith(MARKER)).toBe(true);
  });

  it("gives no reason for blank or non-string input", () => {
    expect(cleanMcpApprovalReason("")).toBeUndefined();
    expect(cleanMcpApprovalReason("\u200b\u202e\n")).toBeUndefined();
    expect(cleanMcpApprovalReason(42)).toBeUndefined();
  });
});
