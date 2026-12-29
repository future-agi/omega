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
const onCancel = vi.fn();
beforeEach(() => {
  onSend.mockReset();
  onCancel.mockReset();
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
const show = (whenBusy: string | undefined, lastInput: unknown = { bike: 1 }) =>
  act(async () =>
    root.render(
      <Composer
        entryId="wash"
        agent="Wash bay"
        schema={null}
        lastInput={lastInput}
        phase={{ kind: "running" }}
        busy={false}
        problem={undefined}
        whenBusy={whenBusy}
        onSend={onSend}
        onCancel={onCancel}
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

it("takes Enter held down on Run as one send, and a double click on Stop as one stop", async () => {
  await show("Queue the new turn");
  const key = (repeat: boolean) => {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      repeat,
    });
    button("run-submit")!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  // The browser clicks a button for every Enter that is not taken from it.
  expect([key(false), key(true), key(true)]).toEqual([false, true, true]);
  for (const detail of [1, 2])
    await act(async () => {
      button("run-action")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  expect(onCancel).toHaveBeenCalledTimes(1);
});

it("leaves the box as it was written when the sent input comes back as the last one", async () => {
  await show("Queue the new turn");
  const area = () => host.querySelector<HTMLTextAreaElement>("#run-input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      area(),
      '{"bike":2}',
    );
    area().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press();
  expect(onSend).toHaveBeenCalledWith({ bike: 2 });
  area().select();
  await show("Queue the new turn", { bike: 2 });
  expect(area().value).toBe('{"bike":2}');
  expect([area().selectionStart, area().selectionEnd]).toEqual([0, 10]);
  await show("Queue the new turn", { bike: 3 });
  expect(JSON.parse(area().value)).toEqual({ bike: 3 });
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
