// @vitest-environment jsdom
// The deployment's controls live in the header, not in the caller's identity popover. On a wide screen the header itself offers
// Deploy, Schedules and, for a caller the list refuses deploying, "Stop or resume" (with Deploy allowed, Stop and Resume sit in
// the Deploy panel). On a phone the ☰ menu holds them under their own "Deployment" heading, each a labelled item; a refused one is
// greyed, aria-disabled, with its reason on its own line under the label, outside the button so its name is the label alone. The stylesheet hides the header's own buttons exactly
// where the menu's items show, so each is reachable once at every width. Deterministic component interactions in jsdom with a
// stand-in connection, and the stylesheet's rules as written; not browser evidence (e2e/caller-r7-header.spec.ts and
// e2e/caller-r7-phone.spec.ts measure it in Chromium).
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCallerAbility } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ProjectsLinks } from "../projects/ProjectsLink.js";
import { SchedulesAction } from "../schedules/SchedulesAction.js";
import { DeployAction } from "./DeployAction.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../annotation-queues/registrations.js", () => ({ reviewDrawer: { id: "review", label: "Review", Drawer: () => null } }));
vi.mock("../schedules/SchedulesPanel.js", () => ({ SchedulesPanel: () => <div role="dialog" data-testid="schedules-panel">Schedules</div> }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const idle = { attempt: 0, version: 0, state: "idle", logs: [], url: null };
function connectionFor(may: readonly StudioCallerAbility[], server = "omega serve") {
  const api = {
    send: vi.fn(async () => idle),
    getDeploymentStop: vi.fn(async () => ({ stopped: null })),
    stopDeployment: vi.fn(async () => ({ stopped: null })),
    resumeDeployment: vi.fn(async () => ({ stopped: null }))
  };
  return {
    api, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"],
      server: { name: server, version: "test" }, caller: { kind: "user", name: "Vera", may } },
    call: <T,>(request: (client: typeof api) => Promise<T>) => request(api),
    subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
}
let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
const use = (may: readonly StudioCallerAbility[], server?: string) => {
  const connection = connectionFor(may, server);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { use([]); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

/** The header as App wires it: Deploy and Schedules in the status position, then the places (the ☰ menu on a phone). */
async function header(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<header className="header" data-testid="header" data-workspace="false">
    <div className="header-side"><DeployAction /><SchedulesAction /><ProjectsLinks /></div>
  </header>));
  return host;
}
const q = <T extends Element = HTMLElement>(selector: string) => host!.querySelector<T>(selector);
async function openMenu(): Promise<HTMLElement> {
  await act(async () => { q<HTMLButtonElement>('[data-testid="header-menu"]')!.click(); });
  const group = q('[data-testid="header-menu-deployment"]');
  expect(group, "the ☰ menu has a Deployment group").not.toBeNull();
  return group!;
}
/** The item's label: its own words (a refused item's reason is outside it). */
const label = (item: Element) => item.textContent?.trim();

describe("the header's own way to Stop or resume", () => {
  it("a caller the list lets stop but not deploy finds Stop or resume in the header, and it opens Stop and Resume", async () => {
    use(["deployment:stop"]);
    await header();
    const stop = q<HTMLButtonElement>('[data-testid="header-stop"]');
    expect(stop, "a Stop or resume button in the header").not.toBeNull();
    expect(stop!.textContent).toBe("Stop or resume");
    expect(stop!.disabled).toBe(false);
    await act(async () => { stop!.click(); });
    // The sheet is its own chunk (DeployPanel.tsx and StopSheet.tsx, loaded on first open): it shows once that load is in.
    await act(async () => { await Promise.all([import("./DeployPanel.js"), import("./StopSheet.js")]); });
    expect(q('[role="dialog"]')?.textContent).toMatch(/^Stop or resume support-desk/);
  });

  it("refused, Deploy and Stop or resume are off with the reason in words on its own line under each (no hover title alone)", async () => {
    await header();
    for (const [testId, ability] of [["header-deploy", "deployment:deploy"], ["header-stop", "deployment:stop"]] as const) {
      const button = q<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
      expect(button, testId).not.toBeNull();
      expect(button.disabled, testId).toBe(true);
      // The button and its reason stack in one small column: the reason is the line under the button.
      const column = button.parentElement!;
      expect(column.classList.contains("header-act"), `${testId} sits in a column with its reason`).toBe(true);
      expect(column.lastElementChild?.textContent, testId).toBe(CALLER_REFUSED_REASON[ability]);
      expect(button.getAttribute("aria-describedby"), testId).toBe(column.lastElementChild!.id);
    }
  });

  it("with Deploy allowed there is no separate Stop button (Stop and Resume are in the Deploy panel), and in omega dev none at all", async () => {
    use(["deployment:deploy", "deployment:stop"]);
    await header();
    expect(q('[data-testid="header-stop"]')).toBeNull();
    act(() => root?.unmount()); host?.remove();
    use([], "omega dev");
    await header();
    expect(q('[data-testid="header-stop"]')).toBeNull();
  });
});

describe("the ☰ menu's Deployment group on a phone", () => {
  it("has its own heading and the labelled items Deploy, Schedules and Stop or resume the deployment", async () => {
    use(["deployment:deploy", "deployment:stop"]);
    await header();
    const group = await openMenu();
    const head = group.querySelector(".header-places-head");
    expect(head?.textContent).toBe("Deployment");
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-labelledby")).toBe(head!.id);
    const items = [...group.querySelectorAll("button")];
    expect(items.map(label)).toEqual(["Deploy", "Schedules", "Stop or resume the deployment"]);
    for (const item of items) expect(item.getAttribute("aria-disabled"), label(item)).toBeNull();
  });

  it("leaves Schedules out when the header has no Schedules, and Stop out where nothing is deployed (omega dev)", async () => {
    use([], "omega dev");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<header className="header" data-testid="header"><DeployAction /><ProjectsLinks /></header>));
    const group = await openMenu();
    expect([...group.querySelectorAll("button")].map(label)).toEqual(["Deploy"]);
  });

  it("for a viewer, a refused item is greyed (aria-disabled, the one refused style) with its reason on its own line, and a tap leaves the menu open", async () => {
    await header();
    const group = await openMenu();
    const items = [...group.querySelectorAll<HTMLButtonElement>("button")];
    const reasons: Record<string, string> = { Deploy: CALLER_REFUSED_REASON["deployment:deploy"], "Stop or resume the deployment": CALLER_REFUSED_REASON["deployment:stop"] };
    for (const item of items) {
      const words = label(item)!;
      if (words === "Schedules") { expect(item.getAttribute("aria-disabled")).toBeNull(); continue; }
      expect(item.getAttribute("aria-disabled"), words).toBe("true");
      expect(item.classList.contains("menu-refused"), words).toBe(true);
      // The reason is out of the item's name: not inside the button, but the line under it in one .refused-control column, describing it.
      expect(item.querySelector(".refused-note"), words).toBeNull();
      expect(words, "the name is the label alone").not.toContain("Your role");
      const note = document.getElementById(item.getAttribute("aria-describedby") ?? "");
      expect(note?.textContent, words).toBe(reasons[words]);
      expect(note?.classList.contains("refused-line"), words).toBe(true);
      expect(item.parentElement?.classList.contains("refused-control"), words).toBe(true);
      expect(item.nextElementSibling, words).toBe(note);
      expect(item.title, words).toBe(reasons[words]);
    }
    const listened = vi.fn();
    window.addEventListener("studio:open-deploy", listened);
    await act(async () => { items[0]!.click(); });
    // A tap on the reason under it does nothing either: the list stays open.
    await act(async () => { document.getElementById(items[0]!.getAttribute("aria-describedby")!)!.click(); });
    window.removeEventListener("studio:open-deploy", listened);
    expect(listened).not.toHaveBeenCalled();
    expect(q('[data-testid="header-menu"]')!.getAttribute("aria-expanded")).toBe("true");
  });

  it("an item opens the same panel as the header's button, and the choice closes the menu", async () => {
    use(["deployment:stop"]);
    await header();
    let group = await openMenu();
    await act(async () => { [...group.querySelectorAll("button")].find((item) => label(item) === "Schedules")!.click(); });
    expect(q('[data-testid="header-menu"]')!.getAttribute("aria-expanded")).toBe("false");
    await vi.waitFor(() => expect(q('[data-testid="schedules-panel"]')).not.toBeNull());
    group = await openMenu();
    await act(async () => { [...group.querySelectorAll("button")].find((item) => label(item) === "Stop or resume the deployment")!.click(); });
    expect([...host!.querySelectorAll('[role="dialog"]')].some((dialog) => /^Stop or resume support-desk/.test(dialog.textContent ?? ""))).toBe(true);
  });

  it("Escape closes the menu and returns focus to the ☰ button", async () => {
    await header();
    await openMenu();
    const item = q<HTMLButtonElement>('[data-testid="header-menu-deployment"] button')!;
    item.focus();
    await act(async () => { item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(q('[data-testid="header-menu"]')!.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(q('[data-testid="header-menu"]'));
  });
});

describe("each deployment control is reachable once at every width (the stylesheet as written)", () => {
  const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = (query: string) => [...css.matchAll(new RegExp(`@media \\(${query}\\) \\{([\\s\\S]*?)\\n\\}`, "g"))].map((block) => block[1]!).join("\n");
  const outside = css.replace(/@media[^{]*\{[\s\S]*?\n\}/g, "");
  const hides = (text: string, selector: string) => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^{}]*\\{[^}]*display:\\s*none`).test(text);

  it("on a wide screen the ☰ menu's Deployment group is not drawn (the header's own buttons are)", () => {
    expect(hides(outside, ".header-places-deployment")).toBe(true);
  });

  it("below 600 px the header's Deploy, Schedules and Stop or resume leave the row, and the ☰ group shows", () => {
    const phone = blocks("max-width: 599px");
    for (const selector of [".header .header-deploy", ".header .header-schedules", ".header .header-act"]) {
      expect(hides(phone, selector), selector).toBe(true);
    }
    expect(phone).toMatch(/\.header \.header-places-deployment[^{}]*\{[^}]*display:\s*flex/);
  });

  it("a refused header control shows the not-allowed cursor, never the busy one", () => {
    expect(outside).toMatch(/\.header-act > \.header-nav:disabled\s*\{[^}]*cursor:\s*not-allowed/);
    expect(outside).toMatch(/\.header-act\s*\{[^}]*flex-direction:\s*column/);
  });
});
