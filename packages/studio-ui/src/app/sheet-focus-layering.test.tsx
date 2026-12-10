// @vitest-environment jsdom
// A drawer beside the workspace and a frame under another dialog leave focus where the person put it.
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { DrawerChunkShell } from "./chunk-frame.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function mount(element: ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  await act(async () => { root.render(element); });
  return { host, render: (next: ReactElement) => act(async () => { root.render(next); }) };
}
const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

it("lets Tab from the workspace beside an open drawer pass", async () => {
  // jsdom lays nothing out; every control counts as shown here.
  const rects = HTMLElement.prototype.getClientRects;
  HTMLElement.prototype.getClientRects = function () { return [this.getBoundingClientRect()] as unknown as DOMRectList; };
  cleanups.push(() => { HTMLElement.prototype.getClientRects = rects; });
  const { host } = await mount(<><textarea aria-label="Message" />
    <DrawerChunkShell title="Run record" close={() => undefined} failed={false} /></>);
  const composer = host.querySelector("textarea")!;
  await act(async () => { composer.focus(); });
  let passed = true;
  await act(async () => { passed = key("Tab"); });
  expect(passed).toBe(true);
  expect(document.activeElement).toBe(composer);
});

it("keeps focus in a dialog opened over a drawer whose chunk then fails", async () => {
  const retry = () => undefined;
  const page = (failed: boolean) => <>
    <DrawerChunkShell title="Run record" close={() => undefined} failed={failed} retry={failed ? retry : undefined} />
    <div role="dialog" aria-modal="true" aria-label="Keyboard shortcuts"><button type="button">Done</button></div>
  </>;
  const { host, render } = await mount(page(false));
  const done = host.querySelector<HTMLButtonElement>('[aria-label="Keyboard shortcuts"] button')!;
  await act(async () => { done.focus(); });
  await render(page(true));
  expect(host.querySelector('[data-testid="chunk-retry"]')).not.toBeNull();
  expect(document.activeElement).toBe(done);
});
