// @vitest-environment jsdom
// The Runs, Projects and project pages, the caller's popover, Home's list of chats and the Switch to a real model sheet load their code
// when they are first opened. When that request is lost the place says so and asks again by itself; it never takes the whole of Studio
// down (a bare lazy() throws to the error screen).
import type { StudioInfo } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let lost = 0;
/** What the code of a page answers with, once `lost` requests for it have been lost. */
const code = (found: object) => () => {
  if (lost-- > 0) throw new Error("Scripted loss of a page's code");
  return found;
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
// Each case asks for its code anew.
beforeEach(() => {
  vi.resetModules();
  vi.doMock(
    "../runs/RunsSheet.js",
    code({ RunsScreen: () => <h1>Runs page</h1>, RunsSheet: () => null }),
  );
  vi.doMock(
    "../projects/lazy-pages.js",
    code({
      ProjectsScreen: () => <h1>Projects page</h1>,
      ProjectScreen: () => <h1>Project page</h1>,
      RunProjectLink: () => null,
    }),
  );
  vi.doMock(
    "../connection/CallerPopover.js",
    code({ CallerPopover: () => <h1>Signed in as Ada</h1> }),
  );
  vi.doMock("../threads/ThreadsRail.js", code({ ThreadsRail: () => <h1>Chats</h1> }));
  vi.doMock(
    "../add-model/SwitchModelSheet.js",
    code({ SwitchModelSheet: () => <h1>Real models</h1> }),
  );
  vi.useFakeTimers();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});
const settle = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await vi.dynamicImportSettled();
  });
async function open(page: ReactElement): Promise<void> {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root.render(
      <>
        <header>Studio</header>
        {page}
      </>,
    );
  });
}

const navigate = () => undefined;
const close = () => undefined;
/** A page behind omega serve, where the header has the caller's chip. */
async function servedChip(): Promise<ReactElement> {
  const { CallerChip } = await import("./CallerChip.js");
  const { ConnectionProvider } = await import("../connection/ConnectionProvider.js");
  const { StudioConnection } = await import("../connection/connection.js");
  const connection = new StudioConnection(window.location.origin, "k".repeat(43));
  vi.spyOn(connection.api, "info").mockResolvedValue({
    protocol: "studio-protocol/1.0",
    supported: ["1.0"],
    server: { name: "omega serve", version: "0.0.1" },
    project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
    capabilities: [],
    caller: { name: "Ada", kind: "user" },
  } as unknown as StudioInfo);
  await connection.probe();
  return (
    <ConnectionProvider connection={connection}>
      <CallerChip />
    </ConnectionProvider>
  );
}
it.each([
  {
    name: "Runs",
    heading: "Runs page",
    page: async () => {
      const { LazyRunsScreen: Runs } = await import("../runs/registrations.js");
      return <Runs navigate={navigate} />;
    },
  },
  {
    name: "Projects",
    heading: "Projects page",
    page: async () => {
      const { LazyProjectsScreen: Projects } = await import("../projects/ProjectScreens.js");
      return <Projects navigate={navigate} />;
    },
  },
  {
    name: "Project",
    heading: "Project page",
    page: async () => {
      const { LazyProjectScreen: Project } = await import("../projects/ProjectScreens.js");
      return <Project projectId="p1" navigate={navigate} />;
    },
  },
  { name: "This panel", heading: "Signed in as Ada", page: servedChip, press: "caller-chip" },
  {
    name: "The list of chats",
    heading: "Chats",
    page: async () => {
      const { HomeHistory: History } = await import("../home/HomeHistory.js");
      return <History entryId="support" navigate={navigate} />;
    },
  },
  {
    name: "Switch model sheet",
    heading: "Real models",
    page: async () => {
      const { LazySwitchModelSheet: Sheet } = await import("../add-model/switch-model-chunk.js");
      return <Sheet entryId="support" close={close} />;
    },
  },
] as const)(
  "$name says that its code did not load, tries again by itself and then opens",
  async ({ name, heading, page, ...from }) => {
    lost = 4;
    await open(await page());
    if ("press" in from)
      await act(async () => {
        host.querySelector<HTMLButtonElement>(`[data-testid="${from.press}"]`)!.click();
      });
    await settle();
    expect(host.querySelector("header")?.textContent).toBe("Studio");
    // The place's own line; the chip has a second, empty one for its key note.
    const line = () =>
      [...host.querySelectorAll('[role="status"]')].map((status) => status.textContent).join("");
    expect(line()).toBe(`${name} did not load.`);
    expect(host.textContent).toContain("Attempt 1 of 3. Trying again…");
    // The third attempt was the last by itself: from there a person tries again.
    await settle(2_000);
    await settle(2_000);
    const again = host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]')!;
    expect(line()).toBe(`${name} did not load. Try again.`);
    again.focus();
    await act(async () => {
      again.click();
    });
    await settle();
    await settle(2_000);
    expect(host.querySelector("h1")?.textContent).toBe(heading);
    expect(host.querySelector('[data-testid="chunk-retry"]')).toBeNull();
    // Try again is gone; the list's box has the focus, so Tab goes on into the list and not to the top of the page.
    if (name === "The list of chats")
      expect(document.activeElement).toBe(host.querySelector(".home-history"));
  },
);
