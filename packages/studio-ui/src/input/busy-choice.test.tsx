// @vitest-environment jsdom
// While a turn runs, Run stays beside Stop only when Run settings say what to do with the next turn.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RUN_OPTIONS, sendsWhenBusy } from "../run-options/run-options.js";
import { Composer } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLElement;
const onSend = vi.fn();
beforeEach(() => {
  onSend.mockReset();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const show = (whenBusy: string | undefined) =>
  act(async () =>
    root.render(
      <Composer
        entryId="wash"
        agent="Wash bay"
        schema={null}
        lastInput={{ bike: 1 }}
        phase={{ kind: "running" }}
        busy={false}
        problem={undefined}
        whenBusy={whenBusy}
        onSend={onSend}
        onCancel={() => undefined}
        onContinue={() => undefined}
      />,
    ),
  );
const press = () =>
  act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  });
const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

it("sends the next turn while one runs when it is to be queued, and says so on the button", async () => {
  await show("Queue the new turn");
  expect(button("run-action")?.textContent).toBe("Stop");
  expect(button("run-submit")?.title).toBe("Queue the new turn");
  await press();
  expect(onSend).toHaveBeenCalledWith({ bike: 1 });
  expect(host.querySelector('[data-testid="input-problem"]')).toBeNull();
});

it("takes a double click, or a key held down, as one send", async () => {
  await show("Queue the new turn");
  const click = (detail: number) =>
    act(async () => {
      button("run-submit")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail }),
      );
    });
  await click(1);
  await click(2);
  expect(onSend).toHaveBeenCalledTimes(1);
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, repeat: true }),
      );
  });
  expect(onSend).toHaveBeenCalledTimes(1);
});

it("holds the next turn back without such a choice", async () => {
  await show(undefined);
  expect(button("run-submit")).toBeNull();
  await press();
  expect(onSend).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="input-problem"]')?.textContent).toContain(
    "This turn is still running",
  );
});

it("sends for Queue and both Cancel choices only", () => {
  const says = (multitaskStrategy: (typeof DEFAULT_RUN_OPTIONS)["multitaskStrategy"]) =>
    sendsWhenBusy({ ...DEFAULT_RUN_OPTIONS, multitaskStrategy });
  expect([says(""), says("reject"), says("enqueue"), says("interrupt"), says("rollback")]).toEqual([
    undefined,
    undefined,
    "Queue the new turn",
    "Cancel the running one",
    "Cancel and delete the running one",
  ]);
});
