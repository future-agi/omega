import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";
import { ALL_NEWS } from "./whats-new.js";

afterEach(cleanup);

const STATUS = { model: "stand-in", branch: "main" } as unknown as Parameters<
  typeof ChatApp
>[0]["initialStatus"];
const SAFETY: TuiMessage = {
  id: "start-safety-1",
  role: "system",
  text: "It asks before it changes anything.",
};
const NEWS = ["A thing that opens", "Another one"];

function chat() {
  const home = mkdtempSync(path.join(tmpdir(), "omega-start-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(
    path.join(home, "chat-input-history.jsonl"),
    `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", text: "hello" })}\n`,
  );
  let handlers: TuiEventHandlers | undefined;
  const base = createMockTuiController({ schedule: () => {} });
  const controller = {
    ...base,
    start(h: TuiEventHandlers) {
      handlers = h;
      base.start(h);
    },
  };
  const ui = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={100}
      workspaceRoot={home}
      env={{ OMEGA_HOME: home, HOME: home }}
      version="1.14.2"
      news={NEWS}
      show="arrives"
    />,
  );
  return {
    ui,
    home,
    say: (message: TuiMessage) => handlers!.onMessage(message),
    rows: () => (ui.lastFrame() ?? "").split("\n").map((row) => row.trim()),
  };
}

/** The row with the words of the person, beside their name or below it. */
const said = (rows: readonly string[]): number => rows.findIndex((row) => /^(?:You +)?hello$/u.test(row));

describe("a chat that opens after an update", () => {
  it("says what is new in its header, with the line about safety, until the first message, and once", async () => {
    const { rows, say } = chat();
    await vi.waitFor(() => expect(rows()).toContain("New"));
    const at = rows().indexOf("New");
    say(SAFETY);
    await vi.waitFor(() => expect(rows()).toContain(SAFETY.text));
    // The row was kept for it: nothing has moved.
    expect(rows().indexOf("New")).toBe(at);
    expect(rows().slice(1, at + 4)).toEqual([
      SAFETY.text,
      "",
      "New",
      ...NEWS,
      ALL_NEWS,
    ]);
    say({ id: "u-1", role: "user", text: "hello" });
    await vi.waitFor(() => expect(said(rows())).toBeGreaterThan(0));
    for (const once of [SAFETY.text, "New", ALL_NEWS])
      expect(rows().filter((row) => row === once)).toHaveLength(1);
    expect(said(rows())).toBeGreaterThan(rows().indexOf(ALL_NEWS));
  });

  it("says in the chat only what the rows at the bottom do not, when the header was printed before the line about safety", async () => {
    const { rows, say } = chat();
    await vi.waitFor(() => expect(rows()).toContain("New"));
    say({ id: "sys-1", role: "system", text: "A note of the start" });
    await vi.waitFor(() => expect(rows().join("\n")).toContain("A note of the start"));
    const unsaid = "AGENTS.md is not used until you trust this folder: /trust";
    say({ ...SAFETY, text: `${SAFETY.text} ${unsaid}` });
    await vi.waitFor(() => expect(rows()).toContain(unsaid));
    expect(rows().join("\n")).not.toContain(SAFETY.text);
  });

  it("says it once: after /clear the header names the folder, and nothing is new any more", async () => {
    const { rows, say, ui } = chat();
    await vi.waitFor(() => expect(rows()).toContain("New"));
    say(SAFETY);
    say({ id: "u-1", role: "user", text: "hello" });
    await vi.waitFor(() => expect(said(rows())).toBeGreaterThan(0));
    const headers = (): number => rows().filter((row) => row.startsWith("Omega in ")).length;
    const before = headers();
    ui.stdin.write("/clear");
    await vi.waitFor(() => expect(rows().join("\n")).toContain("/clear"));
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(headers()).toBeGreaterThan(before));
    expect(rows().filter((row) => row === "New").length).toBeLessThanOrEqual(1);
    const last = rows()
      .map((row) => row.startsWith("Omega in "))
      .lastIndexOf(true);
    expect(rows().slice(last)).not.toContain("New");
  });

  it("keeps its version, so that the next start says only what is newer", async () => {
    const { home, rows } = chat();
    await vi.waitFor(() => expect(rows()).toContain("New"));
    await vi.waitFor(() =>
      expect(
        JSON.parse(readFileSync(path.join(home, "tui-preferences.json"), "utf8")),
      ).toMatchObject({ startedVersion: "1.14.2" }),
    );
  });
});
