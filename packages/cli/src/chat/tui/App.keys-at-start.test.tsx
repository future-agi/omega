/** The keys that leave while a chat starts, and Esc+key on Ctrl+R history search and slash menus. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { ChatApp } from "./App.js";
import { STARTUP_STATUS_LABEL } from "./busy-input-policy.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { messageBoxText } from "./message-box.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

const [CTRL_C, CTRL_D, CTRL_R, ESC, DOWN, ENTER] = ["\x03", "\x04", "\x12", "\x1b", "\x1b[B", "\r"];
const apps: ReturnType<typeof render>[] = [];
afterEach(() => apps.splice(0).forEach((app) => app.unmount()));

async function chat(statusLabel: string, busy = true) {
  const status = {
    model: "sim-model",
    branch: "main",
    sandbox: true,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
    bgTasks: 0,
    busy,
    statusLabel,
  } as const;
  const stop = vi.fn();
  const submit = vi.fn();
  const controller = {
    start: (handlers: TuiEventHandlers) => handlers.onStatus(status),
    stop,
    interrupt: vi.fn(),
    submit,
    resolveApproval: vi.fn(async () => {}),
  } as unknown as ChatTuiController;
  const app = render(
    <ChatApp controller={controller} initialStatus={status} columns={80} rows={30} />,
  );
  apps.push(app);
  const frame = (): string => app.lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toMatch(/Ask anything|Write here/u));
  const type = async (text: string): Promise<void> => {
    app.stdin.write(text);
    await vi.waitFor(() => expect(frame()).toMatch(new RegExp(`^[ ❯]*${text}`, "mu")));
  };
  return { stop, submit, frame, type, press: (key: string) => app.stdin.write(key) };
}
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it("Ctrl+D leaves at once while the chat starts", async () => {
  const { stop, press } = await chat(STARTUP_STATUS_LABEL);
  press(CTRL_D);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("keeps the terminal in key mode when the folder question closes: a Ctrl+D right behind it is not lost", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-keys-at-start-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const stop = vi.fn();
  const env = { OMEGA_HOME: path.join(folder, "home") } as NodeJS.ProcessEnv;
  const status = { model: "sim-model", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0 };
  const app = render(
    <ChatApp
      controller={{ ...createMockTuiController({ schedule: () => {} }), stop }}
      initialStatus={{
        ...status,
        costUsd: 0,
        costPriced: false,
        bgTasks: 0,
        busy: false,
        statusLabel: "ready",
      }}
      workspaceRoot={folder}
      env={env}
      trustCeremony={buildTrustCeremony({ workspaceRoot: folder, homeDir: "/home/dev" })}
      columns={80}
      rows={30}
    />,
  );
  apps.push(app);
  await vi.waitFor(() => expect(app.lastFrame()).toContain("Do you trust the folder"));
  await pause(300);
  // In line mode the terminal keeps a Ctrl+D for itself: it ends a line that nobody reads.
  const stdin = app.stdin as unknown as { setRawMode: (raw: boolean) => void };
  const mode = vi.spyOn(stdin, "setRawMode");
  app.stdin.write(ESC);
  await vi.waitFor(() => expect(app.lastFrame()).toContain("Ask anything"));
  await pause(100);
  expect(mode.mock.calls.filter(([raw]) => !raw)).toEqual([]);
  app.stdin.write(CTRL_D);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  // At the end the terminal is given back.
  app.unmount();
  expect(mode).toHaveBeenLastCalledWith(false);
});

it("Ctrl+D does nothing while an answer is written, or while something stands in the box", async () => {
  const working = await chat("working");
  working.press(CTRL_D);
  const starting = await chat(STARTUP_STATUS_LABEL);
  await starting.type("hello");
  starting.press(CTRL_D);
  await pause(500);
  expect(working.stop).not.toHaveBeenCalled();
  expect(starting.stop).not.toHaveBeenCalled();
  expect(starting.frame()).toMatch(/^[ ❯]*hello/mu);
});

it.each([
  ["Ctrl+D", CTRL_D],
  ["Ctrl+C", CTRL_C],
])("loses no letter that is read together with %s", async (name, key) => {
  const { stop, frame, press } = await chat(STARTUP_STATUS_LABEL);
  press(`hello${key}`);
  if (name === "Ctrl+D") await vi.waitFor(() => expect(frame()).toMatch(/^[ ❯]*hello/mu));
  else await vi.waitFor(() => expect(frame()).toContain("Cleared. Up brings it back."));
  await pause(300);
  expect(stop).not.toHaveBeenCalled();
});

it("Ctrl+D leaves also when it is read together with an Esc", async () => {
  const { stop, press } = await chat(STARTUP_STATUS_LABEL);
  press(`${ESC}${CTRL_D}`);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("Ctrl+C says what the next one does while the chat starts, and not that something is stopping", async () => {
  const { stop, frame, press } = await chat(STARTUP_STATUS_LABEL);
  press(CTRL_C);
  await vi.waitFor(() => expect(frame()).toContain("Ctrl+C again leaves"));
  await pause(500);
  expect(frame()).not.toContain("Still stopping");
  expect(stop).not.toHaveBeenCalled();
  press(CTRL_C);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("Ctrl+C clears what was typed while the chat starts", async () => {
  const { stop, frame, type, press } = await chat(STARTUP_STATUS_LABEL);
  await type("hello");
  press(CTRL_C);
  await vi.waitFor(() => expect(frame()).toContain("Cleared. Up brings it back."));
  expect(frame()).not.toMatch(/^[ ❯]*hello/mu);
  expect(stop).not.toHaveBeenCalled();
});

it.each([
  ["Down", DOWN],
  ["Enter", ENTER],
])(
  "Esc+%s in one read closes Ctrl+R history search cleanly without accepting a match",
  async (_label, trailing) => {
    const { frame, submit, type, press } = await chat("ready", false);
    await type("one two");
    press(ENTER);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    press(CTRL_R);
    await vi.waitFor(() => expect(frame()).toContain("Type to search"));
    press(`${ESC}${trailing}`);
    await vi.waitFor(() => expect(frame()).not.toContain("Type to search"));
    await pause(150);
    expect(messageBoxText(frame())).toBe("");
  },
);

it.each([
  ["Down", DOWN],
  ["Enter", ENTER],
])(
  "Esc+%s in one read closes the slash menu cleanly without submitting or inserting a newline",
  async (_label, trailing) => {
    const { frame, submit, press } = await chat("ready", false);
    press("/");
    await vi.waitFor(() => expect(frame()).toContain("/help"));
    press(`${ESC}${trailing}`);
    await vi.waitFor(() => expect(frame()).not.toContain("/help"));
    await pause(150);
    expect(submit).not.toHaveBeenCalled();
    expect(frame()).not.toMatch(/^[ ❯]*\/\s*$/mu);
  },
);
