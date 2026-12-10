import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import type { ToolResult } from "@omega/core";
import { MessageLine } from "./components/MessageLine.js";
import { defaultTuiTheme } from "./theme.js";
import { previewToolResult } from "./tool-output-preview.js";
import { summarizeToolResult } from "./tool-result-summary.js";
import { deriveToolResultState, deriveTuiToolState } from "./tool-result-status.js";
import { applyTuiEvent, initialTuiState } from "./state.js";

const PROTOCOL = "omega.session-search.v1";

/** Drive a settled tool result through the controller seams, the reducer and the card, as the live TUI does. */
function settleCard(result: ToolResult) {
  const state = deriveToolResultState(result);
  const summary = summarizeToolResult(result.name, result.content, result.ok !== false);
  const preview = previewToolResult(result, summary);
  const tool = { id: result.id, name: result.name, state, ...preview, ...(summary !== undefined ? { summary } : {}) };
  let app = initialTuiState({
    model: "echo", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
    costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
  });
  app = applyTuiEvent(app, { type: "tool", tool });
  app = applyTuiEvent(app, { type: "streamEnd" });
  const message = app.messages[0]!;
  const view = render(<MessageLine theme={defaultTuiTheme} message={message} />);
  const frame = view.lastFrame() ?? "";
  view.unmount();
  return { state, summary, message, frame };
}

const zeroHits: ToolResult = {
  id: "ss-zero",
  name: "session_search",
  ok: true,
  content: {
    protocol: PROTOCOL, tool: "session_search", ok: true, query: "zephyr-lattice",
    sessionsSearched: 4, sessionsMatched: 0, shown: 0, truncated: false, hits: [],
    next: { resume: "/resume <sessionId>", historyAll: "/history --all <query>" },
  },
};

const tooBroad: ToolResult = {
  id: "ss-broad",
  name: "session_search",
  ok: true,
  content: {
    protocol: PROTOCOL, tool: "session_search", ok: false, reason: "query_too_broad",
    detail: "name a topic word, or call session_search with recent: true",
    refusal: {
      code: "MEMORY_QUERY_TOO_BROAD",
      cause: "The query has only common words, so it names no topic.",
      next: "Name a topic word, or call session_search with recent: true.",
      kind: "input",
    },
  },
};

const emptyQuery: ToolResult = {
  id: "ss-empty",
  name: "session_search",
  ok: true,
  content: { protocol: PROTOCOL, tool: "session_search", ok: false, reason: "empty_query", detail: "pass a non-empty query string" },
};

describe("Session Search tool card state", () => {
  it("shows a zero-hit session_search as a successful completed call", () => {
    const card = settleCard(zeroHits);
    expect(card.state).toBe("ok");
    expect(card.message.tool?.state).toBe("ok");
    expect(card.frame).toContain("✓ Session Search");
    expect(card.frame).not.toContain("✗");
  });

  it.each([
    ["query_too_broad", tooBroad, "refused · query too broad"],
    ["empty_query", emptyQuery, "refused · empty query"],
  ] as const)("renders a %s refusal as a neutral refused card, not the red failure state", (_reason, result, summary) => {
    const card = settleCard(result);
    expect(card.state).toBe("ok");
    expect(card.summary).toBe(summary);
    expect(card.message.tool?.state).toBe("ok");
    expect(card.frame).toContain("○ Session Search");
    // With a refusal envelope the card body is its cause and next step; without one, the summary line.
    expect(card.frame).toContain(result === tooBroad ? "Next: Name a topic word" : summary);
    expect(card.frame).not.toContain("✗");
    expect(card.frame).not.toContain("✓ Session Search");
  });

  it("keeps the refusal neutral when the card is rebuilt from its raw receipt (namespaced name)", () => {
    const raw = JSON.stringify(tooBroad.content, null, 2);
    expect(deriveTuiToolState({ name: "omega__session_search", state: "ok", raw, output: "refused · query too broad" })).toBe("ok");
  });

  it("keeps a session_search store failure on the red failure card", () => {
    const card = settleCard({
      id: "ss-store",
      name: "session_search",
      ok: true,
      content: { protocol: PROTOCOL, tool: "session_search", ok: false, reason: "store_unavailable", detail: "synthetic store fault" },
    });
    expect(card.state).toBe("failed");
    expect(card.frame).toContain("✗ Session Search");
  });

  it("does not relax ok:false detection for other tools that carry the same reason", () => {
    for (const name of ["web_fetch", "file_read", "custom_lookup"]) {
      expect(deriveToolResultState({ name, ok: true, content: { ok: false, reason: "query_too_broad" } })).toBe("failed");
    }
  });

  it("keeps a runtime-failed session_search call failed whatever its content says", () => {
    expect(deriveToolResultState({ name: "session_search", ok: false, content: tooBroad.content })).toBe("failed");
  });
});
