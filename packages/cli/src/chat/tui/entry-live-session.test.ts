import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listLiveSessions, registerLiveSession } from "../live-sessions.js";
import { chatSendCommand } from "../operator-send.js";
import { trackTuiLiveSession } from "./entry.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("full-screen chat in the live session view", () => {
  it("reports busy/idle and cost from status, and counts approval cards until each is answered", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-live-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    let wrapped: TuiEventHandlers | undefined;
    const resolved: string[] = [];
    const controller = {
      start(handlers: TuiEventHandlers) { wrapped = handlers; },
      submit() {},
      interrupt() {},
      stop() {},
      resolveApproval(id: string) { resolved.push(id); },
      currentSessionId: () => "chat-tui-1"
    } as unknown as ChatTuiController;
    trackTuiLiveSession(controller, "/work/app", env);
    const seen: string[] = [];
    const noop = () => {};
    void controller.start({
      onMessage: noop, onStreamDelta: noop, onStreamEnd: noop, onTool: noop, onThinking: noop, onModelOptions: noop, onExit: noop,
      onStatus: () => { seen.push("status"); },
      onApproval: () => { seen.push("approval"); }
    } as unknown as TuiEventHandlers);
    expect(listLiveSessions({ env })).toEqual([expect.objectContaining({ sessionId: "chat-tui-1", surface: "fullscreen", state: "starting" })]);

    wrapped!.onStatus({ busy: true, costUsd: 0.25, costPriced: true });
    expect(listLiveSessions({ env })[0]).toMatchObject({ state: "working", costUsd: 0.25, costPriced: true });
    wrapped!.onApproval({ id: "appr-1", command: "rm -rf build" } as unknown as TuiApprovalRequest);
    expect(listLiveSessions({ env })[0]).toMatchObject({ state: "waiting-approval", pendingApprovals: 1 });
    void controller.resolveApproval("appr-1", "allow" as never);
    expect(resolved).toEqual(["appr-1"]);
    wrapped!.onStatus({ busy: false });
    expect(listLiveSessions({ env })[0]).toMatchObject({ state: "idle", pendingApprovals: 0 });
    // The App's own handlers still receive every event.
    expect(seen).toEqual(["status", "approval", "status"]);
  });

  it("takes a prompt from another program only once the controller knows that it may, and says why not", async () => {
    const root = mkdtempSync("/tmp/omega-tui-live-"); // short: a socket's path has little room
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const prompts: string[] = [];
    let why: string | null | undefined = null;
    trackTuiLiveSession({
      start() {}, submit() {}, interrupt() {}, stop() {}, currentSessionId: () => "chat-tui-2",
      externalRefusal: () => why,
      submitExternal: (text: string) => { prompts.push(text); return { accepted: true }; }
    } as unknown as ChatTuiController, root, env);
    const send = async (): Promise<string> => {
      let said = "";
      const write = (text: string): boolean => { said += text; return true; };
      await chatSendCommand(["--session", "chat-tui-2", "hello"], { env, stdout: { write }, stderr: { write } });
      return said;
    };
    await expect.poll(send).toContain("not ready for a prompt");
    why = "a command could send prompts too";
    expect(await send()).toContain(why);
    expect(prompts).toEqual([]);
    why = undefined;
    expect(await send()).toContain("sent to chat-tui-2");
    expect(prompts).toEqual(["hello"]);
  });

  it("says once, after the chat has started, that another chat can change the same files", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-live-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    // The test runner's parent stands in for the other chat: a process that runs and started before this moment.
    const other = registerLiveSession({ sessionId: "other", workspace: root, surface: "line", env, pid: process.ppid });
    const open = async (sayOtherChat?: boolean): Promise<string[]> => {
      const said: string[] = [];
      const controller = {
        async start(handlers: TuiEventHandlers) { await Promise.resolve(); handlers.onMessage({ id: "restored", role: "system", text: "restored" }); },
        submit() {}, interrupt() {}, stop() {}
      } as unknown as ChatTuiController;
      trackTuiLiveSession(controller, root, env, sayOtherChat);
      await controller.start({ onMessage: (message: { text: string }) => { said.push(message.text); }, onStatus() {}, onApproval() {} } as unknown as TuiEventHandlers);
      await new Promise((resolve) => setImmediate(resolve));
      return said;
    };
    expect(await open(true)).toEqual(["restored", "Another chat is open in this folder. Both can change the same files."]);
    expect(await open()).toEqual(["restored"]); // --shared, or nobody at a terminal
    other.close();
    expect(await open(true)).toEqual(["restored"]);
  });
});
