// @vitest-environment jsdom
// Deploy and Add a model show the same chunk error as the other sheets: the cause and the attempt, while they try again.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { DeployTrigger } from "./deploy-menu.js";
import type { StudioModelNeed } from "../add-model/model-access.js";
import { useModelGate } from "../add-model/useModelGate.js";

vi.mock("./DeployPanel.js", () => { throw new Error("Scripted deploy chunk failure"); });
vi.mock("../add-model/AddModelSheet.js", () => { throw new Error("Scripted model sheet chunk failure"); });
vi.mock("../connection/ConnectionProvider.js", () => {
  const need: StudioModelNeed = { entryId: "support", model: "test:model", ready: false, provider: null, alternatives: [], setupCommand: null };
  const api = { send: async () => need };
  const connection = {
    api, subscribeIdentity: () => () => undefined, call: (read: (client: typeof api) => unknown) => read(api),
    info: { capabilities: ["model-keys"], server: { name: "omega dev" }, project: { name: "Example project" } }, gate: { kind: "ready" }
  };
  return { useConnection: () => ({ connection, epoch: 0 }), useOptionalConnection: () => ({ connection, epoch: 0 }) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function mount(element: React.ReactElement): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return host;
}
function cause(host: HTMLElement): string | null | undefined {
  const retry = host.querySelector('[data-testid="chunk-retry"]'), id = retry?.getAttribute("aria-describedby");
  // During an automatic attempt there is no Try again to describe, and the note stands alone.
  return id ? host.querySelector(`[id="${id}"]`)?.textContent : retry ? null : host.querySelector('[id^="chunk-note-"]')?.textContent ?? null;
}

function Gate() {
  const { gate, sheet } = useModelGate();
  return <><button onClick={() => void gate.beforeSend?.({ id: "support", label: "Support" })}>Send</button>{sheet}</>;
}

it.each([
  { name: "Deploy", Page: DeployTrigger, attempt: 2 },
  // Its chunk is first asked for as the sheet opens, not with the page.
  { name: "Add a model", Page: Gate, attempt: 1 }
])("$name says why its chunk did not load and which attempt it was", async ({ Page, attempt }) => {
  const host = await mount(<Page />);
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => { host.querySelector("button")!.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelectorAll('[data-testid="chunk-retry"]')).toHaveLength(0);
  expect(cause(dialog)).toBe(`The request failed. Attempt ${attempt} of 3. Trying again…`);
});
