import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TuiStatus } from "./types.js";

// Run the real entrypoint. Capture only Ink's first mount; no provider or browser is called.
const painted: ReactElement[] = [];
const paintedOn: unknown[] = [];
vi.mock("./changed-rows-stdout.js", async (original) => ({ ...(await original<object>()), changedRowsStdout: (stdout: unknown) => ({ changedRowsOf: stdout }) }));
vi.mock("ink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ink")>()),
  render: (element: ReactElement, options: { readonly stdout: unknown }) => {
    painted.push(element); paintedOn.push(options.stdout);
    return { waitUntilExit: async () => {}, unmount() {}, rerender() {}, cleanup() {}, clear() {} };
  }
}));
const { runChatTui } = await import("./entry.js");
const { DEMO_STATUS_LABEL } = await import("./mock-controller.js");
const roots: string[] = [];
afterEach(() => {
  painted.splice(0); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function firstStatus(element: ReactElement | undefined): TuiStatus | undefined {
  const boundary = element as ReactElement<{ readonly children?: ReactElement<{ readonly initialStatus?: TuiStatus }> }> | undefined;
  return boundary?.props.children?.props.initialStatus;
}
describe("demo entry: the first frame is already labelled", () => {
  it("mounts the App with the demo label before the controller emits a status", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "tui2-entry-")); roots.push(root);
    const workspace = path.join(root, "ws"); mkdirSync(workspace);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const code = await runChatTui(["--demo"], { workspace, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain") } });
    expect(code).toBe(0); expect(painted).toHaveLength(1);
    expect(paintedOn).toEqual([{ changedRowsOf: process.stdout }]); // frames send only the rows that changed
    expect(firstStatus(painted[0])?.statusLabel).toBe(DEMO_STATUS_LABEL);
    expect(firstStatus(painted[0])?.statusLabel).not.toBe("ready");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });
});

describe("a launch with no AI model connected: the first frame can say so", () => {
  const launchedWithoutModel = async (args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<boolean | undefined> => {
    const root = mkdtempSync(path.join(os.tmpdir(), "tui2-entry-")); roots.push(root);
    const workspace = path.join(root, "ws"); mkdirSync(workspace);
    const exit = vi.spyOn(process, "exit").mockClear().mockImplementation((() => undefined) as never);
    await runChatTui(args, { workspace, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), ...extra } });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    const boundary = painted.at(-1) as ReactElement<{ readonly children?: ReactElement<{ readonly launchedWithoutModel?: boolean }> }>;
    return boundary.props.children?.props.launchedWithoutModel;
  };
  it("with nothing to talk to", async () => {
    expect(await launchedWithoutModel([])).toBe(true);
  });
  it("not when the arguments or the environment name a model route, nor in the demo", async () => {
    expect(await launchedWithoutModel(["--backend", "echo"])).toBeUndefined();
    expect(await launchedWithoutModel([], { OMEGA_CHAT_LIVE: "1", OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" })).toBeUndefined();
    expect(await launchedWithoutModel(["--demo"])).toBeUndefined();
  });
});
