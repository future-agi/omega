import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Tests must never read the developer's real home (saved logins reorder the auth menu). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => cleanup());

const STATUS = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

describe("/mode typed in the composer", () => {
  it("asks the controller for task-only full access and never sets the session mode", async () => {
    const setTaskPermissionMode = vi.fn(() => ({ ok: true as const }));
    const setPermissionMode = vi.fn();
    const controller = {
      start(handlers: TuiEventHandlers) {
        handlers.onStatus({ statusLabel: "ready", busy: false });
      },
      submit: vi.fn(),
      interrupt() {},
      resolveApproval() {},
      stop() {},
      permissionMode: () => "default" as const,
      setPermissionMode,
      setTaskPermissionMode,
    } as unknown as ChatTuiController;
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("opus"));
    stdin.write("/mode full-access --task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("--task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(setTaskPermissionMode).toHaveBeenCalledWith("full-access"));
    expect(setPermissionMode).not.toHaveBeenCalled();
  });

  it("says that a forbidden mode is forbidden, and does not report it as set", async () => {
    const setPermissionMode = vi.fn();
    const controller = {
      start(handlers: TuiEventHandlers) {
        handlers.onStatus({ statusLabel: "ready", busy: false });
      },
      submit: vi.fn(),
      interrupt() {},
      resolveApproval() {},
      stop() {},
      permissionMode: () => "default" as const,
      permissionModeRefusal: (mode: string) =>
        mode === "auto-edit" ? "no auto-edit on this computer." : undefined,
      setPermissionMode,
    } as unknown as ChatTuiController;
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("opus"));
    stdin.write("/mode auto-edit");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("auto-edit"));
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").toContain("Not applied: no auto-edit on this computer."),
    );
    expect(lastFrame() ?? "").not.toContain("permission mode →");
    expect(setPermissionMode).not.toHaveBeenCalled();
  });
});
