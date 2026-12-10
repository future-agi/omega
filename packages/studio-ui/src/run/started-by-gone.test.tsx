// @vitest-environment jsdom
// A caller that is gone keeps its type and its last-known name: a run a since-deleted schedule started says "Started by
// schedule 0 6 * * * (deleted)", with the entry it had and no way to open the schedule. That is not "Caller unknown" (a run
// stamped with no caller Studio can name), and neither ever falls back to "You".
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioRunStarter } from "@omega/studio-protocol/client";

vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({ connection: { info: undefined, call: async () => ({}) }, gate: { kind: "ready" }, epoch: 0 });
  return { useConnection: value, useOptionalConnection: value };
});
const { StartedByLine, startedByWords, starterWho } = await import("./StartedBy.js");

const deleted: StudioRunStarter = { kind: "schedule", schedule: { id: "cron_1", entry: "summarizer", cron: "0 6 * * *", timezone: "UTC", scheduledAt: "2026-11-12T06:00:00.000Z", deleted: true } };
const unknown: StudioRunStarter = { kind: "unknown" };
const line = (starter: StudioRunStarter) => {
  const html = renderToStaticMarkup(<StartedByLine runId="run_1" starter={starter} className="turn-started-by" testId="turn-started-by" />);
  const doc = new DOMParser().parseFromString(html, "text/html");
  return { html, text: doc.body.textContent ?? "", buttons: doc.querySelectorAll("button").length };
};

describe("a caller that is gone", () => {
  it("is the deleted schedule, by its cron expression and entry, with nothing to open", () => {
    expect(startedByWords(deleted)).toBe("Started by schedule 0 6 * * * (deleted)");
    expect(starterWho(deleted)).toBe("Schedule");
    const shown = line(deleted);
    expect(shown.text).toContain("Started by schedule 0 6 * * * (deleted)");
    expect(shown.text).toContain("Schedule: summarizer");
    expect(shown.buttons).toBe(0);
    expect(shown.html).not.toContain("<a ");
    expect(shown.text).not.toMatch(/\bYou\b|Caller unknown/);
  });

  it("is Caller unknown only for a stamp that names no caller, never You", () => {
    expect(startedByWords(unknown)).toBe("Caller unknown");
    expect(starterWho(unknown)).toBe("Caller unknown");
    expect(line(unknown).text).toBe("Caller unknown");
    expect(line(unknown).text).not.toMatch(/\bYou\b|deleted/);
  });

  it("keeps the type of a deleted schedule's Run now", () => {
    const runNow: StudioRunStarter = { kind: "schedule", schedule: { id: "cron_1", entry: "summarizer", cron: "0 6 * * *", timezone: "UTC", runNow: true, deleted: true } };
    expect(startedByWords(runNow)).toBe("Started by schedule 0 6 * * * (deleted) · Run now");
  });
});

describe("a channel user", () => {
  it("is named by the channel and the user id, not as an API client", () => {
    const slack: StudioRunStarter = { kind: "api", channel: "Slack", name: "ULOOPADA" };
    expect(startedByWords(slack)).toBe("Started by Slack user ULOOPADA");
    expect(starterWho(slack)).toBe("Slack user ULOOPADA");
    expect(line(slack).text).toBe("Started by Slack user ULOOPADA");
  });
});
