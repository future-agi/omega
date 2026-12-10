// @vitest-environment jsdom
// Under omega serve started for a project (no deployment stamp, no deploy capability), the phone ☰ menu's stop item and its
// refusal line name this server; on a deployment's own Studio (info names the deployment), they name the deployment.
// Deterministic component interactions in jsdom with a stand-in connection; not browser evidence.
import type { StudioCallerAbility } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeployAction } from "../app/DeployAction.js";
import { ProjectsLinks } from "./ProjectsLink.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context, useOptionalConnection: () => context }));
vi.mock("../annotation-queues/registrations.js", () => ({ reviewDrawer: { id: "review", label: "Review", Drawer: () => null } }));

interface MenuInfoOptions {
  readonly deployment: { readonly name: string; readonly revision: number } | null;
  readonly may: readonly StudioCallerAbility[];
  readonly capabilities?: readonly string[];
}

function connectionFor({ deployment, may, capabilities = [] }: MenuInfoOptions) {
  return {
    api: {},
    epoch: 1,
    gate: { kind: "ready" },
    info: {
      project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
      capabilities,
      server: { name: "omega serve", version: "test" },
      deployment,
      caller: { kind: "user", name: "Vera", may }
    },
    call: () => new Promise(() => undefined),
    subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined
  };
}

let context: { connection: ReturnType<typeof connectionFor>; gate: { kind: string }; epoch: number };
function use(options: MenuInfoOptions): void {
  const connection = connectionFor(options);
  context = { connection, gate: connection.gate, epoch: connection.epoch };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

async function openStopItem(options: MenuInfoOptions): Promise<HTMLButtonElement> {
  use(options);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<header className="header" data-testid="header" data-workspace="false">
    <div className="header-side"><DeployAction /><ProjectsLinks /></div>
  </header>));
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="header-menu"]')!.click(); });
  const item = host.querySelector<HTMLButtonElement>('[data-testid="header-menu-stop"]');
  expect(item, "the ☰ menu holds header-menu-stop").not.toBeNull();
  return item!;
}

describe("the ☰ menu stop item under omega serve for a project", () => {
  it("reads Stop or resume this server under project serve", async () => {
    const item = await openStopItem({ deployment: null, may: ["deployment:stop"] });
    expect(item.textContent?.trim()).toBe("Stop or resume this server");
    expect(item.getAttribute("aria-disabled")).toBeNull();
  });

  it("reads Stop or resume the deployment on a deployment's own info", async () => {
    const item = await openStopItem({ deployment: { name: "walk", revision: 3 }, may: ["deployment:stop"] });
    expect(item.textContent?.trim()).toBe("Stop or resume the deployment");
    expect(item.getAttribute("aria-disabled")).toBeNull();
  });

  it("reads Only the server operator can stop this server when the list refuses deployment:stop under project serve", async () => {
    const item = await openStopItem({ deployment: null, may: [] });
    expect(item.textContent?.trim()).toBe("Stop or resume this server");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.title).toBe("Only the server operator can stop this server");
    const note = document.getElementById(item.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe("Only the server operator can stop this server");
    const headerStop = host!.querySelector<HTMLButtonElement>('[data-testid="header-stop"]');
    expect(headerStop?.disabled).toBe(true);
    expect(headerStop?.title).toBe("Only the server operator can stop this server");
    const headerNote = document.getElementById(headerStop?.getAttribute("aria-describedby") ?? "");
    expect(headerNote?.textContent).toBe("Only the server operator can stop this server");
  });

  it("keeps the deployment refusal line on a deployment's own info", async () => {
    const item = await openStopItem({ deployment: { name: "walk", revision: 3 }, may: [] });
    expect(item.textContent?.trim()).toBe("Stop or resume the deployment");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.title).toBe("Only the server operator can stop the deployment");
    const note = document.getElementById(item.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe("Only the server operator can stop the deployment");
  });
});
