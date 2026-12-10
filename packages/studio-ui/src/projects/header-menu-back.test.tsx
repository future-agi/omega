// @vitest-environment jsdom
// On a phone, browser Back with the header's ☰ menu open closes the menu and leaves the page where it was; closing it with Escape or a
// choice takes its history entry back off, and a link chosen in it keeps its own navigation. Deterministic jsdom history; not browser
// evidence (that is e2e/caller-back-closes.spec.ts).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsLinks } from "./ProjectsLink.js";

vi.mock("../annotation-queues/registrations.js", () => ({ reviewDrawer: { id: "review", label: "Review", Drawer: () => null } }));
vi.mock("../runs/RunsSheet.js", () => ({ RunsSheet: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const find = (testid: string) => host!.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const expanded = () => find("header-menu")!.getAttribute("aria-expanded");
const menuEntry = () => Object.hasOwn((window.history.state ?? {}) as object, "omegaPanel");
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

async function openMenu(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ProjectsLinks />));
  await act(async () => { find("header-menu")!.click(); });
  expect(expanded()).toBe("true");
  await vi.waitFor(() => expect(menuEntry()).toBe(true));
}

beforeEach(() => { window.history.replaceState(null, "", "#/runs"); });
afterEach(async () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); await wait(450); });

describe("browser Back with the ☰ menu open", () => {
  it("closes the menu and leaves the page on its own address", async () => {
    await openMenu();
    await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    await vi.waitFor(() => expect(expanded()).toBe("false"));
    expect(window.location.hash).toBe("#/runs");
  });

  it("Escape closes it and takes its history entry back off", async () => {
    await openMenu();
    await act(async () => { find("header-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(expanded()).toBe("false");
    await vi.waitFor(() => expect(menuEntry()).toBe(false));
    await wait(30);
    expect(window.location.hash).toBe("#/runs");
  });

  it("a link chosen in it keeps its navigation", async () => {
    await openMenu();
    const back = vi.spyOn(window.history, "back");
    await act(async () => { find("projects-link")!.click(); });
    await wait(60);
    expect(expanded()).toBe("false");
    expect(back).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#/projects");
  });
});
