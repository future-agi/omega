import { describe, expect, it } from "vitest";
import { decorateTurnError } from "./auth-error-hint.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import { buildChatSetupRequiredGuidance, formatChatSetupRequiredGuidance } from "./setup-surface.js";
import { renderChatStatusline } from "./statusline.js";
import { formatTuiTurnError } from "./tui/turn-error-copy.js";
import { receiptCellWidth, wrapReceiptText } from "./tui/receipt-layout.js";

const guidance = () => buildChatSetupRequiredGuidance({
  workspaceRoot: "/tmp/ux-fixture", projectId: "ux-fixture", config: {},
  backend: "echo", model: "echo", hasMcpServers: false, preactionDeny: false,
  cause: "project-config", providerReady: true
});

const statusInput = {
  sessionId: "chat-12345678", projectId: "ux-fixture", model: "fixture", providerId: "fixture",
  turn: 1, historyMessages: 2, pinnedContexts: 0,
  cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false }, backgroundTasks: [],
  responseStatus: "blocked" as const, responseDetail: "failed",
  learning: { enabled: false, readiness: "attention" as const }
};

describe("UX-005 automatic setup presentation", () => {
  it("shows the setup state and one existing review action instead of the automatic receipt", () => {
    const out = formatChatSetupRequiredGuidance(guidance(), false);
    expect(out).toBe("\n  Setup is incomplete.\n  Use /setup to review setup.\n");
    expect(out).not.toContain("receipt");
    for (const width of [60, 80, 120]) {
      expect(out.split("\n").every((line) => receiptCellWidth(line) <= width)).toBe(true);
    }
  });

  it("preserves the entire JSON receipt and non-project-config startup guidance", () => {
    const value = guidance();
    expect(formatChatSetupRequiredGuidance(value, true)).toBe(`${JSON.stringify({ setupRequired: value })}\n`);
    for (const cause of ["startup-auth-failure", "startup-unknown-model", "post-wizard"] as const) {
      const expanded = formatChatSetupRequiredGuidance({ ...value, cause }, false);
      expect(expanded).toContain("receipt       omega-chat-setup-required-guidance/v0");
      expect(expanded).toContain("setup action");
    }
  });
});

describe("UX-007 failure hierarchy", () => {
  it("gives an unclassified error one model-selection action before withheld details", () => {
    const out = decorateTurnError('400 {"error":{"message":"invalid request shape"}}');
    expect(out.split("\n").slice(0, 2)).toEqual([
      "Message failed.", "Use /model to choose another model."
    ]);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
    expect(out).not.toMatch(/\/login|credential|will succeed|nothing changed/i);
  });

  it.each([60, 80, 120])("keeps TUI outcome, action, withheld details and code readable at %i columns", (columns) => {
    const text = formatTuiTurnError(new Error(
      `400 {"error":{"message":"${"invalid request shape ".repeat(8)}"},"api_key":"sk-test-ux-secret-424242"}`
    ));
    const lines = wrapReceiptText(text, columns - 2);
    expect(lines[0]).toBe("Message failed.");
    expect(lines[1]).toBe("Use /model to choose another model.");
    expect(lines.every((line) => receiptCellWidth(line) <= columns - 2)).toBe(true);
    expect(text).toContain("[TUI-TURN-001]");
    expect(text).not.toContain("sk-test-ux-secret-424242");
  });

  it.each([60, 80, 120])("keeps secondary line-mode failure text readable at %i columns without terminal escapes", (columns) => {
    const chunks: string[] = [];
    renderFailedTurnOutput({
      io: { stdout: { columns, isTTY: true, write: (text: string) => { chunks.push(text); return true; } }, color: false },
      json: false, turn: 1, line: "hello", attempt: 1, maxAttempts: 1,
      message: `fetch failed: \u001b[2J ${"remote request detail ".repeat(15)}`
    });
    const text = chunks.join("");
    const lines = text.trimEnd().split("\n").filter(Boolean);
    expect(lines.slice(0, 2)).toEqual(["  Turn failed.", "  Use /retry --json to preview the last request."]);
    expect(text.split("\n")).toContain("  Details withheld.");
    expect(text).not.toMatch(/\u001b|\/login|internet|localhost|nothing was changed/i);
    expect(lines.every((line) => receiptCellWidth(line) <= columns)).toBe(true);
    expect(text.match(/\/retry/g)).toHaveLength(1);
  });

  it("withholds human details without rewriting JSON failure fields", () => {
    const message = "fetch failed: Bearer sk-test-ux-secret-424242";
    for (const json of [false, true]) {
      const chunks: string[] = [];
      renderFailedTurnOutput({
        io: { stdout: { write: (text: string) => { chunks.push(text); return true; } }, color: false },
        json, turn: 1, line: "hello", message
      });
      const text = chunks.join("");
      if (json) {
        const result = JSON.parse(text);
        expect(result.error).toBe(message);
        expect(result.recovery.failure.detail).toBe(message);
        expect(result.recovery.execution.automaticReplay).toBe(false);
      } else {
        expect(text).not.toContain("sk-test-ux-secret-424242");
        expect(text.split("\n")).toContain("  Details withheld.");
      }
    }
  });
});

describe("UX-007 whole status identifiers", () => {
  it.each([60, 80, 120])("omits optional fields instead of empty or clipped identities at %i columns", (maxWidth) => {
    for (const model of ["fixture", `fixture-${"x".repeat(128)}`]) {
      const line = renderChatStatusline({ ...statusInput, model, maxWidth }).trimEnd();
      expect(line.length).toBeLessThanOrEqual(maxWidth);
      expect(line).toContain("status=recovery/failed");
      const parts = line.slice("status: ".length).split(" | ");
      for (const part of parts) {
        if (/^(model|m)=/.test(part)) expect(part.split("=")[1]).toBe(model === "fixture" ? model : `${model}@fixture`);
        if (/^(session|s)=/.test(part)) expect(part.split("=")[1]).toBe(statusInput.sessionId);
      }
      expect(line).not.toMatch(/(?:model|session|m|s)=(?:\s|$)/);
      expect(line).not.toContain("...");
    }
  });

  it("uses the space for a complete session when the model cannot fit", () => {
    const line = renderChatStatusline({ ...statusInput, model: "x".repeat(128), maxWidth: 80 });
    expect(line).toMatch(/(?:session|s)=chat-12345678(?: \| |\n)/);
    expect(line).not.toMatch(/(?:model|m)=/);
  });

  it("omits missing human identities rather than painting empty labels", () => {
    const line = renderChatStatusline({ ...statusInput, sessionId: "", model: "", providerId: "", maxWidth: 120 });
    expect(line).not.toMatch(/(?:model|session|m|s)=(?:\s|$)/);
  });
});
