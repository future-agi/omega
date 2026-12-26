import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadChatConfigWithDiagnostics } from "../config.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { persistOnboardingProviderChoice } from "../onboarding-persistence.js";

const painted = vi.hoisted(() => [] as ReactElement[]);
vi.mock("ink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ink")>()),
  render: (element: ReactElement) => { painted.push(element); return { waitUntilExit: async () => {}, unmount() {}, rerender() {}, cleanup() {}, clear() {} }; },
}));
vi.mock("./live-controller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./live-controller.js")>()),
  createLiveTuiController: () => ({ start() {}, submit() {}, interrupt() {}, stop() {} }),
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

  it("CT-03: a model of this computer that was chosen in an undecided folder is not asked for again there", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-g3-relaunch-undecided-")); roots.push(root);
    const io = { workspace: root, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") } };
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await runChatTui([], io);
    expect(onboarding()).toBe(true);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    persistOnboardingProviderChoice({ workspaceRoot: root, backend: "ollama", model: "fixture-local", configured: true });
    await runChatTui([], io);
    expect(onboarding()).toBe(false); // the chat runs on that model either way; only what the file says about setup is not used
    const withheld = loadChatConfigWithDiagnostics(root, io.env, { migrate: false }).diagnostics.filter((d) => d.code === "trust-withheld");
    expect(withheld.map((d) => d.message)).toEqual([expect.stringContaining("setup.completedAt not used: this directory is not trusted")]);
  });
});
