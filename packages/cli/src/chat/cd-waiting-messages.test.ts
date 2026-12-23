import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { moveWaitingMessages, showWaitingLines } from "./cd-waiting-messages.js";
import {
  pendingChatRelaunch,
  requestChatRelaunch,
  runChatRelaunchSync,
  takeChatRelaunch,
} from "./chat-relaunch.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createProfile } from "./profiles.js";
import { fileComposerDraftStore } from "./tui/composer-draft-store.js";
import { createTuiTurnQueue } from "./tui/turn-queue.js";

// The real one replaces this process.
const installed = vi.hoisted(() => ({ runs: [] as string[] }));
vi.mock("@omega/studio", async (original) => ({
  ...(await original<typeof import("@omega/studio")>()),
  becomeInstalledCommand: (command: string) => {
    installed.runs.push(command);
    return 0;
  },
}));

const roots: string[] = [];
afterEach(() => {
  takeChatRelaunch();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-cd-waiting-"));
  roots.push(root);
  const target = path.join(root, "to");
  mkdirSync(path.join(target, ".omega"), { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
  const queue = createTuiTurnQueue();
  const move = (note?: string) =>
    requestChatRelaunch({
      args: ["--workspace", target, "--session", "chat"],
      cwd: target,
      recordId: "record-2",
      ...(note !== undefined ? { note } : {}),
    });
  return { target, env, queue, move };
}

describe("messages that wait when /cd ends the chat", () => {
  it("go into the message box of the new chat, before what was typed, and are not sent", () => {
    const { env, queue, move } = fixture();
    queue.add("first");
    queue.add("second");
    fileComposerDraftStore(env).save("record-1", { text: "half a line", pastes: [] });
    move("This chat runs in the default profile now.");
    moveWaitingMessages(queue, "record-1", env);
    expect(fileComposerDraftStore(env).load("record-2")?.text).toBe("first\nsecond\nhalf a line");
    expect(fileComposerDraftStore(env).load("record-1")).toBeUndefined();
    expect(queue.size()).toBe(0); // the old session would send them when it is opened again
    expect(pendingChatRelaunch()?.note).toBe(
      "This chat runs in the default profile now. 2 messages were still waiting: not sent, now in the message box.",
    );
  });

  it("go where the new chat reads them when its folder names a profile", () => {
    const { target, env, queue, move } = fixture();
    createProfile({ name: "work", env });
    writeFileSync(
      path.join(target, ".omega", "chat.config.json"),
      JSON.stringify({ profile: "work" }),
    );
    recordDirectoryTrustDecision({
      workspaceRoot: target,
      decision: "trusted",
      sessionId: "test",
      env,
    });
    queue.add("first");
    move();
    moveWaitingMessages(queue, "record-1", env);
    expect(fileComposerDraftStore({ ...env, OMEGA_PROFILE: "work" }).load("record-2")?.text).toBe(
      "first",
    );
    expect(fileComposerDraftStore(env).load("record-2")).toBeUndefined();
  });

  it("are shown when the box can not hold them, and a waiting command is named", () => {
    const { env, queue, move } = fixture();
    queue.add("x".repeat(1_100_000));
    queue.add("/status", "/status", { run: "slash" });
    move();
    moveWaitingMessages(queue, "record-1", env);
    const note = pendingChatRelaunch()?.note ?? "";
    expect(note).toMatch(/^1 message was still waiting and not sent:\n {2}x{100}/u);
    expect(note).toMatch(/ Not run: \/status$/u);
  });

  it("are shown when the new chat has no saved record, and nothing is kept under the session name", () => {
    const { target, env, queue } = fixture();
    queue.add("first");
    requestChatRelaunch({ args: ["--session", "chat"], cwd: target });
    moveWaitingMessages(queue, "record-1", env);
    expect(pendingChatRelaunch()?.note).toBe("1 message was still waiting and not sent:\n  first");
    expect(fileComposerDraftStore(env).load("chat")).toBeUndefined();
  });

  it("nothing waits: nothing is said, and unsent text still goes along", () => {
    const { env, queue, move } = fixture();
    move();
    const before = pendingChatRelaunch();
    moveWaitingMessages(queue, "record-1", env);
    expect(pendingChatRelaunch()).toEqual(before);
    fileComposerDraftStore(env).save("record-1", { text: "half a line", pastes: [] });
    moveWaitingMessages(queue, "record-1", env);
    expect(pendingChatRelaunch()).toEqual(before);
    expect(fileComposerDraftStore(env).load("record-2")?.text).toBe("half a line");
  });

  it("line mode shows them", () => {
    const { move } = fixture();
    showWaitingLines(["first"]);
    expect(pendingChatRelaunch()).toBeUndefined();
    move();
    showWaitingLines([]);
    expect(pendingChatRelaunch()?.note).toBeUndefined();
    showWaitingLines(["first", "second"]);
    expect(pendingChatRelaunch()?.note).toBe(
      "2 messages were still waiting and not sent:\n  first\n  second",
    );
  });

  it("stay with the chat that /restart opens again, and line mode shows them before it starts", () => {
    const { target, env, queue } = fixture();
    const restart = { command: "/omega", note: "" };
    const request = { args: ["--session", "chat-1"], cwd: target, restart };
    queue.add("first");
    requestChatRelaunch(request);
    moveWaitingMessages(queue, "record-1", env);
    expect(queue.size()).toBe(1);
    expect(fileComposerDraftStore(env).load("record-1")).toBeUndefined();
    expect(pendingChatRelaunch()).toEqual(request);

    showWaitingLines(["first"]);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(runChatRelaunchSync(takeChatRelaunch()!, { env })).toBe(0);
      expect(stderr.mock.calls.join("")).toContain(
        "1 message was still waiting and not sent:\n  first",
      );
    } finally {
      stderr.mockRestore();
    }
    expect(installed.runs).toEqual(["/omega"]);
  });
});
