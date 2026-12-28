import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { Composer, type ComposerProps } from "./Composer.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

let host: ActionHost | undefined;
function mount(phase: ComposerProps["phase"], onStopAndUndo?: () => void) {
  host = new ActionHost(() => <Composer entryId="stop-undo" agent="Graph" schema={null} lastInput={undefined} phase={phase}
    onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined}
    {...(onStopAndUndo === undefined ? {} : ({ onStopAndUndo } as object))} />);
  host.render();
}
const count = (id: string) => controls(host!.tree, id).length;

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("document", { activeElement: null, getElementById: () => null, querySelector: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

it("a running turn offers Stop and undo beside Cancel and undoes only after Undo turn", () => {
  const spy = vi.fn();
  mount({ kind: "running" }, spy);
  expect(count("run-stop-undo")).toBe(1);
  expect(count("run-action")).toBe(1);
  click(host!, "run-stop-undo");
  expect(spy).not.toHaveBeenCalled();
  expect(count("run-stop-undo-confirm")).toBe(1);
  expect(count("run-stop-undo-keep")).toBe(1);
  click(host!, "run-stop-undo-keep");
  expect(count("run-stop-undo")).toBe(1);
  expect(spy).not.toHaveBeenCalled();
  click(host!, "run-stop-undo");
  click(host!, "run-stop-undo-confirm");
  expect(spy).toHaveBeenCalledTimes(1);
  host!.unmount();
  mount({ kind: "running" });
  expect(count("run-stop-undo")).toBe(0);
  host!.unmount();
  mount({ kind: "idle" }, spy);
  expect(count("run-stop-undo")).toBe(0);
});

it("two confirms send one rollback: while the undo is pending the button reads Undoing… (a status, not a disabled control)", () => {
  const spy = vi.fn(() => new Promise<void>(() => undefined));
  mount({ kind: "running" }, spy);
  click(host!, "run-stop-undo");
  click(host!, "run-stop-undo-confirm");
  expect(spy).toHaveBeenCalledTimes(1);
  expect(count("run-stop-undo-confirm")).toBe(0);
  expect(count("run-stop-undo")).toBe(0);
  expect(count("run-stop-undo-pending")).toBe(1);
  expect((controls(host!.tree, "run-stop-undo-pending")[0]!.props as { role?: string }).role).toBe("status");
  expect(spy).toHaveBeenCalledTimes(1);
});

it("plain Stop still sends a plain cancel with no rollback", () => {
  const undo = vi.fn();
  const cancel = vi.fn();
  host = new ActionHost(() => <Composer entryId="stop-undo" agent="Graph" schema={null} lastInput={undefined} phase={{ kind: "running" }}
    onSend={() => undefined} onCancel={cancel} onContinue={() => undefined} busy={false} problem={undefined} {...({ onStopAndUndo: undo } as object)} />);
  host.render();
  click(host, "run-action");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(undo).not.toHaveBeenCalled();
});

it("the second press of a double click on Undo turn opens nothing that slid under it, and the words say what stays", () => {
  vi.useFakeTimers();
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal("window", {
    addEventListener: (kind: string, listener: (event: unknown) => void, capture: unknown) => { if (kind === "click" && capture === true) listeners.add(listener); },
    removeEventListener: (kind: string, listener: (event: unknown) => void) => { if (kind === "click") listeners.delete(listener); }
  });
  const press = (detail: number) => {
    const event = { detail, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    for (const listener of listeners) listener(event);
    return event.preventDefault.mock.calls.length > 0 && event.stopPropagation.mock.calls.length > 0;
  };
  mount({ kind: "running" }, vi.fn());
  click(host!, "run-stop-undo");
  expect(JSON.stringify(host!.tree)).toContain("What the steps did outside this chat stays.");
  expect(press(2)).toBe(false);
  click(host!, "run-stop-undo-confirm");
  expect(press(2)).toBe(true);
  // A press of its own, and one a while later, is the person's.
  expect(press(1)).toBe(false);
  vi.advanceTimersByTime(1_000);
  expect(press(2)).toBe(false);
  vi.useRealTimers();
});
