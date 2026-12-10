/**
 * Story: /sessions copy — resume a session, empty state, title trim, age
 * boundaries, and the App-level "list unavailable" path.
 *
 * SessionPicker unit tests cover render + keys. This story checks copy the
 * picker unit suite does not pin (title ellipsis, 45s age boundary) and the
 * ChatApp /sessions journey.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "../App.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import {
  SessionPicker,
  filterSessions,
  relativeAge,
  shortSessionId
} from "../components/SessionPicker.js";
import { defaultTuiTheme } from "../theme.js";
import type { ChatSessionSummary } from "../../session-controls.js";
import { createMockTuiController } from "../mock-controller.js";
import { STORY_STATUS, submitSlashLine } from "./story-helpers.js";

const { render: renderApp, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const NOW = Date.parse("2026-06-23T12:00:00Z");

const sessions: readonly ChatSessionSummary[] = [
  { id: "a3f9c2d1e0", turns: 12, createdAt: "2026-06-23T10:00:00Z", current: true, title: "Fix payment bug" },
  { id: "7b1e04aa90", turns: 1, createdAt: "2026-06-22T09:00:00Z", current: false }
];

describe("story: session picker copy (public helpers)", () => {
  it("shortSessionId is 8 characters", () => {
    expect(shortSessionId("a3f9c2d1e0f5")).toBe("a3f9c2d1");
    expect(shortSessionId("a3f9c2d1e0f5")).not.toBe("a3f9c2");
    expect(shortSessionId("a3f9c2d1e0f5")).toHaveLength(8);
  });

  it("relativeAge treats 44s as just now and 45s as 1m ago", () => {
    expect(relativeAge("2026-06-23T11:59:16Z", NOW)).toBe("just now");
    expect(relativeAge("2026-06-23T11:59:15Z", NOW)).toBe("1m ago");
  });

  it("filterSessions matches id, title or first message, case-insensitively, and ignores surrounding space", () => {
    expect(filterSessions(sessions, " PAY ").map((s) => s.id)).toEqual(["a3f9c2d1e0"]);
    expect(filterSessions(sessions, "A3F9").map((s) => s.id)).toEqual(["a3f9c2d1e0"]);
    expect(filterSessions([{ ...sessions[1]!, firstMessage: "Draft the release notes" }], "release NOTES").map((s) => s.id)).toEqual(["7b1e04aa90"]);
    expect(filterSessions(sessions, "nope")).toEqual([]);
  });
});

describe("story: session picker copy (render)", () => {
  it("cuts a long /title at 60 characters, the last one an ellipsis (TUI-B04 X31)", () => {
    const long = "ABCDEFGHIJKLMNOPQRSTUVWXYZ-payment-".repeat(3);
    const titled: readonly ChatSessionSummary[] = [
      { id: "a3f9c2d1e0", turns: 2, createdAt: "2026-06-23T10:00:00Z", current: false, title: long }
    ];
    const { lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={titled} now={NOW} columns={120} onResume={() => {}} onCancel={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain(`${long.slice(0, 59)}…`);
    expect(frame).not.toContain(long.slice(0, 60));
    expect(frame).toContain("resume a session");
    expect(frame).toContain("↑/↓ select");
    expect(frame).toContain("esc cancel");
  });

  it("empty copy tells the operator sessions are saved as they chat", () => {
    const { lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={[]} now={NOW} onResume={() => {}} onCancel={() => {}} />
    );
    expect(lastFrame() ?? "").toContain("no past sessions yet — they're saved as you chat.");
  });
});

describe("story: session picker copy (ChatApp /sessions)", () => {
  it("opens the picker with resume-a-session copy when listSessions is wired", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      async listSessions() {
        return sessions;
      }
    };
    const { lastFrame, stdin } = renderApp(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/sessions");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("resume a session"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Fix payment bug");
    expect(frame).toContain("12 turns");
    expect(frame).toContain("1 turn");
    expect(frame).toContain("● current");
    expect(frame).toContain("esc cancel");
  });

  it("without listSessions, /sessions says the list is unavailable instead of opening an empty picker", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = renderApp(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/sessions");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("session list unavailable"));
    expect(lastFrame() ?? "").not.toContain("resume a session");
  });
});
