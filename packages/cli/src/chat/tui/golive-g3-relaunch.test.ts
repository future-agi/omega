import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadChatConfigWithDiagnostics } from "../config.js";
import { pendingChatRelaunch, requestChatRelaunch, takeChatRelaunch } from "../chat-relaunch.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { persistOnboardingProviderChoice } from "../onboarding-persistence.js";

const painted = vi.hoisted(() => [] as ReactElement[]);
const closing = vi.hoisted(() => ({ shutdown: async (): Promise<void> => {} }));
const command = vi.hoisted(() => ({ ownsProcess: false, relaunched: 0 }));
vi.mock("../../bin-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../bin-process.js")>()),
  commandOwnsProcess: () => command.ownsProcess,
}));
vi.mock("../chat-relaunch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-relaunch.js")>()),
  runChatRelaunchSync: () => { command.relaunched += 1; return 7; },
}));
vi.mock("ink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ink")>()),
  render: (element: ReactElement) => { painted.push(element); return { waitUntilExit: async () => {}, unmount() {}, rerender() {}, cleanup() {}, clear() {} }; },
}));
vi.mock("./live-controller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./live-controller.js")>()),
  createLiveTuiController: () => ({ start() {}, submit() {}, interrupt() {}, stop() {}, shutdown: () => closing.shutdown() }),
}));
const { runChatTui } = await import("./entry.js");
const roots: string[] = [];
afterEach(async () => { await new Promise<void>(resolve => setImmediate(resolve)); vi.restoreAllMocks(); painted.splice(0); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function onboarding(): boolean | undefined {
  const boundary = painted.at(-1) as ReactElement<{ children?: ReactElement<{ onboarding?: boolean }> }> | undefined;
  return boundary?.props.children?.props.onboarding;
}

describe("G3 CT-03 saved setup launch wiring", () => {
  it.each(["ollama", "lmstudio"])("CT-03: completed %s setup survives exit and project relaunch without a key", async (backend) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-g3-relaunch-")); roots.push(root);
    const io = { workspace: root, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") } };
    // The operator trusted this workspace: an untrusted directory's saved setup.completedAt is withheld.
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env: io.env });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await runChatTui([], io);
    expect(onboarding()).toBe(true);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    persistOnboardingProviderChoice({ workspaceRoot: root, backend, model: "fixture-local", configured: true });
    await runChatTui([], io);
    expect(onboarding()).toBe(false);
    await runChatTui(["--onboarding"], io);
    expect(onboarding()).toBe(true);
  });

  it("CT-03: an undecided project withholds its saved local setup, so the relaunch opens setup again", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-g3-relaunch-undecided-")); roots.push(root);
    const io = { workspace: root, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") } };
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await runChatTui([], io);
    expect(onboarding()).toBe(true);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    persistOnboardingProviderChoice({ workspaceRoot: root, backend: "ollama", model: "fixture-local", configured: true });
    await runChatTui([], io);
    expect(onboarding()).toBe(true);
    const withheld = loadChatConfigWithDiagnostics(root, io.env, { migrate: false }).diagnostics.filter((d) => d.code === "trust-withheld");
    expect(withheld.map((d) => d.message)).toEqual([expect.stringContaining("setup.completedAt not used: this directory is not trusted")]);
  });

  it("after /cd the next chat starts only when the old one has stopped what it still ran", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-g3-relaunch-cd-")); roots.push(root);
    const io = { workspace: root, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") } };
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let stopped = (): void => {};
    closing.shutdown = () => new Promise<void>((resolve) => { stopped = resolve; });
    requestChatRelaunch({ args: [], cwd: root });
    command.ownsProcess = true;
    try {
      let returned = false;
      const chat = runChatTui([], io).then(() => { returned = true; });
      await vi.waitFor(() => expect(painted).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(returned).toBe(false);
      expect(exit).not.toHaveBeenCalled();
      expect(command.relaunched).toBe(0);
      stopped();
      await chat;
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(7));
      expect(command.relaunched).toBe(1);
    } finally {
      command.ownsProcess = false;
      closing.shutdown = async () => {};
      takeChatRelaunch();
    }
  });

  it("after /cd a program that calls main() goes on at once and still has the request", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-g3-relaunch-program-")); roots.push(root);
    const io = { workspace: root, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") } };
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let stopped = (): void => {};
    closing.shutdown = () => new Promise<void>((resolve) => { stopped = resolve; });
    requestChatRelaunch({ args: [], cwd: root });
    try {
      await runChatTui([], io); // returns although the old chat has not stopped yet
      expect(exit).not.toHaveBeenCalled();
      stopped();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(pendingChatRelaunch()).toEqual({ args: [], cwd: root });
    } finally {
      closing.shutdown = async () => {};
      takeChatRelaunch();
    }
  });
});
