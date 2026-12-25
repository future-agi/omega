// @vitest-environment jsdom
// The boot shell index.html paints lies over the whole page until the first view shows. A page opened, or reloaded, on Runs, on
// Projects or on one project takes it away too; before the server's first answer it stays.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOOT_SHELL_SELECTOR } from "./boot-shell.js";
import { App } from "./App.js";

const h = vi.hoisted(() => ({
  screen: { kind: "runs" } as { kind: string; [key: string]: unknown },
  gate: { kind: "ready" } as { kind: string },
}));
const info = {
  project: { name: "alpha", source: "manifest", entries: 0, loadErrors: 0, found: [], skipped: [] },
  capabilities: [],
  server: { name: "omega dev", version: "test" },
};
const context = () => ({
  connection: { info, call: async () => undefined, epoch: 1, api: {} },
  gate: h.gate,
  offerRefused: undefined,
});
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => context(),
  useOptionalConnection: () => context(),
  useLive: () => true,
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({
    entries: [],
    decisions: [],
    waiting: [],
    runs: [],
    threads: [],
    project: { threads: {} },
    refresh: () => undefined,
  }),
}));
vi.mock("../router/useScreen.js", () => ({ useScreen: () => h.screen }));
vi.mock("../runs/registrations.js", async (original) => ({
  ...(await original<object>()),
  LazyRunsScreen: () => <main>runs</main>,
}));
vi.mock("../projects/ProjectScreens.js", async (original) => ({
  ...(await original<object>()),
  LazyProjectsScreen: () => <main>projects</main>,
  LazyProjectScreen: () => <main>project</main>,
}));
vi.mock("../theme/theme.js", () => ({
  useTheme: () => ({ choice: "system", resolved: "light", cycle: () => undefined }),
}));
vi.mock("./Header.js", () => ({ Header: () => <header /> }));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
vi.mock("../deployment/DeploymentStopNotice.js", () => ({
  DeploymentStopNotice: () => null,
  DeploymentStopReader: () => null,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});
/** Mounts the app beside the boot shell, as index.html and main.tsx do. */
async function open(): Promise<void> {
  document.body.innerHTML =
    '<div id="root"><div class="studio-boot"><p role="status">Loading Studio…</p></div><div id="page"></div></div>';
  root = createRoot(document.getElementById("page")!);
  await act(async () => {
    root!.render(<App />);
  });
}
const shell = () => document.querySelector(BOOT_SHELL_SELECTOR);

describe("the boot shell on a page opened straight on a screen", () => {
  it.each([
    { kind: "runs" },
    { kind: "projects" },
    { kind: "project", projectId: "p1" },
    { kind: "missing", message: "Gone.", deleted: true },
  ])("goes on $kind", async (screen) => {
    h.screen = screen;
    h.gate = { kind: "ready" };
    await open();
    expect(shell()).toBeNull();
  });
  it("stays until the server has answered once", async () => {
    h.screen = { kind: "runs" };
    h.gate = { kind: "checking" };
    await open();
    expect(shell()).not.toBeNull();
  });
});
