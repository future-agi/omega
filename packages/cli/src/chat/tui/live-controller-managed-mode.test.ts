/** The status line names a permission mode only while the approval gate works in it. */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Writes a file once, then answers. */
class WriteOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  async generate({ messages }: Parameters<ModelProvider["generate"]>[0]) {
    if (messages.some(({ role }) => role === "tool")) return { content: "done" };
    const args = { path: "a.txt", content: "x\n" };
    return { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: args }] };
  }
}

describe("a permission mode that the managed settings forbid", () => {
  const roots: string[] = [];
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    setManagedSettingsSystemPathForTests(undefined);
    vi.unstubAllEnvs();
    await controller?.shutdown?.();
    controller = undefined;
    for (const root of roots.splice(0))
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function start(
    modes: object | undefined,
    provider: ModelProvider = new EchoModelProvider(),
  ) {
    const root = await mkdtemp(path.join(tmpdir(), "omega-managed-mode-"));
    roots.push(root);
    vi.stubEnv("OMEGA_HOME", path.join(root, ".omega-home"));
    const managed = path.join(root, "managed.json");
    if (modes !== undefined) await writeFile(managed, JSON.stringify({ modes }));
    setManagedSettingsSystemPathForTests(managed);
    const status: Partial<TuiStatus>[] = [];
    const said: string[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: ({ text }) => said.push(text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next) => status.push(next),
      onApproval: ({ id }) => controller?.resolveApproval(id, "session"),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: { provider, workspace: root },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: root,
    });
    await controller.start(handlers);
    status.length = 0;
    const shown = (): readonly unknown[] =>
      status.flatMap(({ mode }) => (mode === undefined ? [] : [mode]));
    return { live: controller, shown, said, root };
  }

  it("is stepped over by Shift+Tab and not taken over by /mode", async () => {
    const { live, shown } = await start({ disableAutoEditMode: true, disableFullAccessMode: true });
    expect([live.cyclePermissionMode?.(), live.cyclePermissionMode?.()]).toEqual([
      "plan",
      "default",
    ]);
    expect(live.permissionModeRefusal?.("auto-edit")).toContain("is disabled by managed policy");
    for (const mode of ["auto-edit", "full-access"] as const) {
      live.setPermissionMode?.(mode);
      expect(live.permissionMode?.()).toBe("default");
    }
    expect(shown()).not.toContain("auto-edit");
    expect(shown()).not.toContain("full-access");
    expect(live.permissionModeRefusal?.("plan")).toBeUndefined();
  }, 60_000);

  it("is not taken over by the answer that allows edits for the session", async () => {
    const { live, said, root } = await start(
      { disableAutoEditMode: true },
      new WriteOnceProvider(),
    );
    live.setWorkflowMode?.("direct");
    live.submit("write a.txt");
    await vi.waitFor(
      () => expect(said.join("\n")).toContain("This edit only: file edits keep asking."),
      {
        timeout: 20_000,
      },
    );
    await vi.waitFor(() => expect(existsSync(path.join(root, "a.txt"))).toBe(true), {
      timeout: 20_000,
    });
    expect(live.permissionMode?.()).toBe("default");
  }, 60_000);

  it("changes nothing where no mode is forbidden", async () => {
    const { live } = await start(undefined);
    expect([
      live.cyclePermissionMode?.(),
      live.cyclePermissionMode?.(),
      live.cyclePermissionMode?.(),
    ]).toEqual(["auto-edit", "plan", "default"]);
    live.setPermissionMode?.("full-access");
    expect(live.permissionMode?.()).toBe("full-access");
  }, 60_000);
});
