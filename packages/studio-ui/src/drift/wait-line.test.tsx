// @vitest-environment jsdom
// What the page says while runs that were going hold a reload up: the seconds until they are stopped, counted down for the eye and
// said once to a screen reader, or that the change and new messages wait for them. The header says the second in short.
import { StudioClientError } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type DevState, initialDevState } from "./dev-state.js";
import { DevStatus } from "./DevStatus.js";
import { ReloadLine, WaitLine } from "./ReloadLine.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let state: DevState;
vi.mock("./DevEvents.js", () => ({ useDevState: () => state }));
const letRunsFinish = vi.fn();
const connection = {
  call: (request: (api: object) => Promise<unknown>) => request({ letRunsFinish }),
};
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => ({ connection }),
}));

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers({ now: 100_000 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});
const show = async (waits: DevState["waits"]) => {
  state = { ...initialDevState(undefined), reloading: true, waits };
  await act(async () =>
    root.render(
      <>
        <DevStatus />
        <ReloadLine />
      </>,
    ),
  );
};
const line = () => host.querySelector('[data-testid="reload-wait"]');
const seen = () => line()?.querySelector('[aria-hidden="true"]')?.textContent;

it("counts down to the stop, says it once aloud, and is gone when the time is up", async () => {
  await show({ runs: 1, until: 110_000, files: ["entries/router.ts"] });
  const words = (seconds: number) =>
    `Your code changed. The run that is going will be stopped in ${seconds} s; finished steps are kept.`;
  expect(seen()).toBe(words(10));
  expect(line()!.getAttribute("title")).toBe(
    "Changed: entries/router.ts. omega dev --reload defer lets runs finish first.",
  );
  await act(async () => vi.advanceTimersByTime(3_000));
  expect(seen()).toBe(words(7));
  expect(line()!.querySelector(".sr-only")!.textContent).toBe(words(10));
  expect(host.querySelector('[data-testid="dev-reloading"]')!.textContent).toBe("Reloading…");
  await act(async () => vi.advanceTimersByTime(8_000));
  expect(line()).toBeNull();
});

it("says that the change and new messages wait for the runs that are going", async () => {
  await show({ runs: 2, until: undefined, files: [] });
  expect(line()!.textContent).toBe(
    "Your change is loaded when 2 runs have ended. New messages wait until then too.",
  );
  expect(host.querySelector('[data-testid="dev-reloading"]')!.textContent).toBe(
    "Change waits for 2 runs",
  );
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(line()).not.toBeNull();
});

it("says nothing where no run was going", async () => {
  await show(undefined);
  expect(line()).toBeNull();
  state = { ...state, waits: undefined };
  await act(async () => root.render(<WaitLine />));
  expect(host.textContent).toBe("");
});

it("lets the runs finish on a press, once, and says when it could not ask", async () => {
  await show({ runs: 1, until: 110_000, files: ["entries/router.ts"] });
  const button = () => host.querySelector<HTMLButtonElement>('[data-testid="reload-let-finish"]')!;
  expect(button().textContent).toBe("Let it finish");
  expect(button().title).toBe(
    "Your change is loaded when 1 run has ended. New messages wait until then too.",
  );
  letRunsFinish.mockRejectedValueOnce(new TypeError("no answer"));
  await act(async () => button().click());
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("could not ask");
  // The run has ended by itself meanwhile: nothing to say.
  letRunsFinish.mockRejectedValueOnce(new StudioClientError(409, "invalid_request", "none"));
  await act(async () => button().click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  letRunsFinish.mockResolvedValue({ runs: 1 });
  await act(async () => button().click());
  expect(button().disabled).toBe(true);
  expect(letRunsFinish).toHaveBeenCalledTimes(3);
  await show({ runs: 1, until: undefined, files: [] });
  expect(host.querySelector('[data-testid="reload-let-finish"]')).toBeNull();
  await show({ runs: 2, until: 120_000, files: [] });
  expect(button().textContent).toBe("Let them finish");
  expect(button().disabled).toBe(false);
});
