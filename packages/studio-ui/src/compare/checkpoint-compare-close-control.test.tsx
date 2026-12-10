// @vitest-environment jsdom
// The loaded Compare drawer closes from the same control as every other sheet and drawer (app/chunk-frame.tsx SheetClose):
// the header's cross icon button with the spoken name "Close", keeping its test id.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModalDrawerShell } from "../app/chunk-frame.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry?run=run-a");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const shape = (button: Element) => {
  const copy = button.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-testid");
  copy.removeAttribute("aria-label");
  return copy.outerHTML;
};

it("closes from the header's cross icon button, drawn like the other frames' close", async () => {
  const api = { checkpoint: async () => { throw new Error("held"); }, checkpoints: async () => ({ items: [] }), getRun: async () => undefined, listRuns: async () => ({ runs: [] }) };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const close = vi.fn();
  const Drawer = checkpointCompareDrawer.Drawer;
  await act(async () => root.render(<Drawer close={close} entryId="entry" runId="run-a" threadId={undefined} run={undefined} focus={undefined} />));
  const buttons = host.querySelectorAll(".drawer-head button");
  expect(buttons).toHaveLength(1);
  const button = host.querySelector<HTMLButtonElement>('[data-testid="checkpoint-compare-close"]')!;
  expect(button).toBe(buttons[0]);
  expect(button.className).toBe("icon-button");
  expect(button.getAttribute("aria-label")).toBe("Close");
  expect(button.textContent).toBe("");
  const shellHost = document.body.appendChild(document.createElement("div"));
  const shellRoot = createRoot(shellHost);
  await act(async () => shellRoot.render(<ModalDrawerShell title="Compare checkpoints across runs" close={() => undefined} failed={false} />));
  expect(shape(button)).toBe(shape(shellHost.querySelector("header button")!));
  await act(async () => shellRoot.unmount());
  shellHost.remove();
  await act(async () => { button.click(); });
  expect(close).toHaveBeenCalledOnce();
});
