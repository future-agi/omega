// @vitest-environment jsdom
// A delay that is no whole number is said at its field and keeps the sheet open: it was taken as no delay.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RUN_OPTIONS } from "./run-options.js";
import { RunOptionsSheet } from "./RunOptionsSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLElement;
const onDone = vi.fn();
beforeEach(async () => {
  onDone.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <RunOptionsSheet
        value={DEFAULT_RUN_OPTIONS}
        onDone={onDone}
        close={() => undefined}
        projectBeside
      />,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const field = () => host.querySelector<HTMLInputElement>('[data-testid="option-after"]')!;
const done = async (text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
};

it.each(["2.5", "8 s", "ten", "-5"])("does not take %s for a delay", async (text) => {
  await done(text);
  expect(onDone).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="option-after-problem"]')?.textContent).toContain(
    "Write whole seconds",
  );
  expect(document.activeElement).toBe(field());
  await done("3");
  expect(onDone.mock.calls[0]![0]).toMatchObject({ afterSeconds: 3 });
});

it("takes an empty field as no delay", async () => {
  await done("");
  expect(onDone.mock.calls[0]![0]).toMatchObject({ afterSeconds: 0 });
});
