// @vitest-environment jsdom
// The phone's ☰ button names what its list holds: "Projects, Runs and Review", and "Projects, Runs, Review and Deployment" when the list
// ends with the header's Deploy, Schedules and Stop or resume and the stylesheet draws that group (on a phone the header is one row,
// so on every page those leave it for the menu), so a screen reader hears that the deployment's controls are there. Deterministic component interactions in jsdom with a stand-in connection; not
// browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeployAction } from "../app/DeployAction.js";
import { ProjectsLinks } from "./ProjectsLink.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../annotation-queues/registrations.js", () => ({ reviewDrawer: { id: "review", label: "Review", Drawer: () => null } }));

const connection = {
  api: {}, epoch: 1, gate: { kind: "ready" },
  info: { project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["deploy"],
    server: { name: "omega serve", version: "test" }, caller: { kind: "user", name: "Vera", may: [] } },
  call: () => new Promise(() => undefined), subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
};
const context = { connection, gate: connection.gate, epoch: connection.epoch };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

async function header(deploy: boolean, { chip = true, workspace = false } = {}): Promise<HTMLButtonElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<header className="header" data-testid="header" data-workspace={String(workspace)}>
    <div className="header-side">{deploy && <DeployAction />}<ProjectsLinks />{chip && <span className="caller" />}</div>
  </header>));
  return host.querySelector<HTMLButtonElement>('[data-testid="header-menu"]')!;
}

describe("the ☰ button's name says what its list holds", () => {
  it("adds Deployment when the header has Deploy, so the list ends with the Deployment group", async () => {
    const menu = await header(true);
    expect(menu.getAttribute("aria-label")).toBe("Projects, Runs, Review and Deployment");
    await act(async () => { menu.click(); });
    expect(host!.querySelector('[data-testid="header-menu-deployment"]')).not.toBeNull();
  });

  it("adds Deployment on omega dev's Home too, where a phone's one-row header also moves Deploy into the group", async () => {
    const menu = await header(true, { chip: false });
    expect(menu.getAttribute("aria-label")).toBe("Projects, Runs, Review and Deployment");
  });

  it("adds Deployment inside an agent, where the group shows with no caller chip", async () => {
    const menu = await header(true, { chip: false, workspace: true });
    expect(menu.getAttribute("aria-label")).toBe("Projects, Runs, Review and Deployment");
  });

  it("stays Projects, Runs and Review where the header has no deployment controls", async () => {
    const menu = await header(false);
    expect(menu.getAttribute("aria-label")).toBe("Projects, Runs and Review");
    await act(async () => { menu.click(); });
    expect(host!.querySelector('[data-testid="header-menu-deployment"]')).toBeNull();
  });
});
