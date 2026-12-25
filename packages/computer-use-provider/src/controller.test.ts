import { describe, expect, it } from "vitest";

import { ComputerUseController, ComputerUseRefusedError } from "./controller.js";
import { createComputerUseApprovalHandler, createComputerUseAuthorizer } from "./governance.js";
import { parseAnthropicComputerAction } from "./native-anthropic.js";
import { parseGeminiComputerCall } from "./native-gemini.js";
import { parseOpenAIComputerAction } from "./native-openai.js";
import { computerActionRisk, decideComputerAction } from "./policy.js";
import { formatComputerUseEvent } from "./session-record.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";

const approvalRequest = (toolName: string, args: Record<string, unknown>) =>
  ({ id: "a1", toolName, callId: "c1", arguments: args, reason: "policy" }) as never;

describe("the policy", () => {
  it("rates key chords that reach the session as high risk", () => {
    expect(computerActionRisk({ type: "key", keys: "ctrl+s" })).toBe("medium");
    expect(computerActionRisk({ type: "key", keys: "super+e" })).toBe("high");
    expect(computerActionRisk({ type: "key", keys: "ctrl+alt+Delete" })).toBe("high");
    expect(computerActionRisk({ type: "key", keys: "alt+F4" })).toBe("high");
    expect(computerActionRisk({ type: "screenshot" })).toBe("low");
    expect(computerActionRisk({ type: "type", text: "x" }, { risk: { type: "high" } })).toBe("high");
  });

  it("rates raw X modifier keysyms and any F-key spelling the same as the alias spellings", () => {
    for (const keys of [
      "Super_L", "Super_R+e", "Meta_L", "Hyper_L+l", "alt+f4", "Alt_L+F4", "Alt_R+tab", "Alt_L+Tab", "alt+ISO_Left_Tab",
      "Control_L+Alt_L+Delete", "ctrl+Alt_L+BackSpace", "Control_R+alt+F2", "ALT+F4"
    ]) {
      expect(computerActionRisk({ type: "key", keys }), keys).toBe("high");
    }
    for (const keys of ["Control_L+s", "Shift_L+Tab", "Alt_L+f", "F4", "ctrl+Tab"]) {
      expect(computerActionRisk({ type: "key", keys }), keys).toBe("medium");
    }
    const screen = { width: 1280, height: 800 };
    for (const action of [
      ...parseGeminiComputerCall("hotkey", { keys: ["Alt_L", "F4"] }, screen),
      ...parseGeminiComputerCall("press_key", { key: "Super_L" }, screen),
      ...parseOpenAIComputerAction({ type: "keypress", keys: ["Super_L"] }, screen),
      ...parseAnthropicComputerAction("key", { text: "Control_L+Alt_L+Delete" }, screen)
    ]) {
      expect(computerActionRisk(action), JSON.stringify(action)).toBe("high");
    }
  });

  it("asks at the threshold, denies listed types and apps off the list", () => {
    const desktopApps = ["terminal", "editor"];
    const decide = (action: Parameters<typeof decideComputerAction>[0]["action"], policy = {}) =>
      decideComputerAction({ action, policy, takeoverActive: false, desktopApps }).verdict;
    expect(decide({ type: "click", x: 1, y: 1, button: "left", clicks: 1 })).toBe("allow");
    expect(decide({ type: "click", x: 1, y: 1, button: "left", clicks: 1 }, { approvalThreshold: "medium" })).toBe("ask");
    expect(decide({ type: "key", keys: "super+e" }, { approvalThreshold: "never" })).toBe("allow");
    expect(decide({ type: "type", text: "x" }, { deniedActions: ["type"] })).toBe("deny");
    expect(decide({ type: "open_app", app: "terminal" }, { allowedApps: ["editor"] })).toBe("deny");
    expect(decide({ type: "open_app", app: "editor" }, { allowedApps: ["editor", "browser"] })).toBe("allow");
  });
});

describe("ComputerUseController", () => {
  it("numbers every action, refusal and screenshot in one record", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { allowedApps: ["editor"] } });
    await controller.perform({ type: "open_app", app: "editor" }, { tool: "computer_open_app" });
    await expect(controller.perform({ type: "open_app", app: "terminal" }, { tool: "computer_open_app" })).rejects.toThrow(ComputerUseRefusedError);
    await controller.perform({ type: "screenshot" }, { tool: "computer_screenshot" });
    await controller.stop();
    expect(controller.record.events().map(formatComputerUseEvent)).toEqual([
      "#1 session.started (1280x800)",
      "#2 action computer_open_app open_app editor -> xedit",
      "#3 screenshot computer_open_app 1280x800 png",
      "#4 action.refused computer_open_app open_app terminal ('terminal' is not an allowed app; allowed: editor)",
      "#5 screenshot computer_screenshot 1280x800 png -> xedit",
      "#6 session.stopped"
    ]);
    expect(desktop.performed).toEqual([{ type: "open_app", app: "editor" }]);
    const shot = controller.record.events()[2]!.screenshot!;
    expect(shot).toMatchObject({ id: "shot-3", bytes: 29, mimeType: "image/png" });
    expect(shot.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await controller.record.screenshot("shot-3")).toBeInstanceOf(Uint8Array);
  });

  it("keeps the session open after failed cleanup and records stopped only after a successful retry (a3-desktop-02)", async () => {
    const desktop = new RecordingDesktop();
    const stopDesktop = desktop.stop.bind(desktop);
    let attempts = 0;
    desktop.stop = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Docker daemon unavailable");
      await stopDesktop();
    };
    const controller = new ComputerUseController({ desktop });
    await controller.start();
    await expect(controller.stop()).rejects.toThrow("Docker daemon unavailable");
    expect(desktop.isRunning()).toBe(true);
    expect(controller.record.events().map((event) => event.kind)).toEqual(["session.started"]);
    await controller.start();
    expect(controller.record.events().map((event) => event.kind)).toEqual(["session.started"]);
    await controller.stop();
    expect(attempts).toBe(2);
    expect(desktop.isRunning()).toBe(false);
    expect(controller.record.events().map((event) => event.kind)).toEqual(["session.started", "session.stopped"]);
    await controller.stop();
    expect(controller.record.events().map((event) => event.kind)).toEqual(["session.started", "session.stopped"]);
  });

  it("does not record session.stopped while desktop removal is still pending (a3-desktop-02)", async () => {
    const desktop = new RecordingDesktop();
    const stopDesktop = desktop.stop.bind(desktop);
    let finish!: () => void;
    let entered!: () => void;
    const removal = new Promise<void>((resolve) => { finish = resolve; });
    const removalStarted = new Promise<void>((resolve) => { entered = resolve; });
    desktop.stop = async () => {
      entered();
      await removal;
      await stopDesktop();
    };
    const controller = new ComputerUseController({ desktop });
    await controller.start();
    const stopping = controller.stop();
    await removalStarted;
    try {
      expect(desktop.isRunning()).toBe(true);
      expect(controller.record.events().map((event) => event.kind)).toEqual(["session.started"]);
    } finally {
      finish();
      await stopping;
    }
    expect(controller.record.events().map((event) => event.kind)).toEqual(["session.started", "session.stopped"]);
  });

  it("keeps the agent blind during a take-over and records no screenshot of it", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await controller.perform({ type: "screenshot" });
    const { viewer } = await controller.startTakeover("sign in to the mail app");
    expect(viewer).toMatchObject({ protocol: "vnc", host: "127.0.0.1" });
    const screenshotsBefore = desktop.screenshots;
    await expect(controller.perform({ type: "screenshot" })).rejects.toThrow("a person has control of the desktop");
    await expect(controller.perform({ type: "type", text: "secret" })).rejects.toThrow("a person has control of the desktop");
    expect(desktop.screenshots).toBe(screenshotsBefore);
    expect(desktop.performed).toEqual([]);
    await controller.endTakeover();
    expect(desktop.viewersClosed).toBe(1);
    await controller.perform({ type: "screenshot" });
    const kinds = controller.record.events().map((event) => event.kind);
    expect(kinds).toEqual(["session.started", "screenshot", "takeover.started", "action.refused", "action.refused", "takeover.ended", "screenshot"]);
  });

  it("asks the approver for a high-risk action when no gate has decided it", async () => {
    const asked: string[] = [];
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({
      desktop,
      settleMs: 0,
      policy: { approve: ({ action, risk }) => { asked.push(`${action.type}:${risk}`); return false; } }
    });
    await expect(controller.perform({ type: "key", keys: "super+e" })).rejects.toThrow("refused by the approver");
    await controller.perform({ type: "key", keys: "ctrl+s" });
    expect(asked).toEqual(["key:high"]);
    expect(desktop.performed).toEqual([{ type: "key", keys: "ctrl+s" }]);
  });

  it("reads an approver's yes or no in words, and refuses what is neither", async () => {
    const performed = async (approved: unknown, reason?: string): Promise<number> => {
      const desktop = new RecordingDesktop();
      const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approve: () => ({ approved, ...(reason === undefined ? {} : { reason }) }) as never } });
      await controller.perform({ type: "key", keys: "super+e" });
      return desktop.performed.length;
    };
    for (const yes of [true, 1, "true", "Yes", " on "]) expect(await performed(yes), JSON.stringify(yes)).toBe(1);
    for (const no of [false, 0, undefined, null, "", "false", "No", "off"]) {
      await expect(performed(no), JSON.stringify(no)).rejects.toThrow("refused by the approver");
    }
    for (const unclear of ["later", {}, [], 2]) {
      await expect(performed(unclear, "see the note"), JSON.stringify(unclear)).rejects.toThrow(
        "the approver answered neither yes nor no; it has to return approved: true or approved: false. Its reason: see the note"
      );
    }
  });

  it("records a desktop failure as action.failed and rethrows it", async () => {
    const desktop = new RecordingDesktop();
    desktop.perform = async () => { throw new Error("xdotool exploded"); };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    await expect(controller.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow("xdotool exploded");
    expect(controller.record.events().at(-1)).toMatchObject({ kind: "action.failed", detail: "xdotool exploded" });
  });
});

describe("the gates", () => {
  it("approve what the policy allows and ask the approver at the threshold", async () => {
    const controller = new ComputerUseController({
      desktop: new RecordingDesktop(),
      policy: { approvalThreshold: "medium", approve: ({ action }) => ({ approved: action.type === "click", reason: "a person said so" }) }
    });
    createComputerUseTools(controller);
    const approve = createComputerUseApprovalHandler(controller);
    expect(await approve(approvalRequest("computer_screenshot", {}), {} as never)).toMatchObject({ approved: true, reviewerId: "computer-use-policy" });
    expect(await approve(approvalRequest("computer_click", { x: 1, y: 1 }), {} as never)).toMatchObject({ approved: true, reason: "a person said so", reviewerId: "computer-use-approver" });
    expect(await approve(approvalRequest("computer_type", { text: "hi" }), {} as never)).toMatchObject({ approved: false });
    expect(await approve(approvalRequest("computer_click", { x: -1, y: 1 }), {} as never)).toMatchObject({ approved: false });
    expect(await approve(approvalRequest("shell_exec", {}), {} as never)).toMatchObject({ approved: false, reason: "'shell_exec' is not a computer-use tool" });
  });

  it("deny before the call runs during a take-over", async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), viewerOnTakeover: false });
    createComputerUseTools(controller);
    const authorize = createComputerUseAuthorizer(controller);
    const input = { toolName: "computer_screenshot", toolCallId: "c1", arguments: {} } as never;
    expect((await authorize.authorize(input)).allowed).toBe(true);
    await controller.startTakeover();
    expect(await authorize.authorize(input)).toMatchObject({ allowed: false, reason: "a person has control of the desktop; wait until they hand it back" });
    expect((await authorize.authorize({ toolName: "terminal_exec", toolCallId: "c2", arguments: {} } as never)).allowed).toBe(false);
  });
});
