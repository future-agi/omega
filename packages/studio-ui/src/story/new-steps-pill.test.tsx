// @vitest-environment jsdom
// The words of the line above the composer (NewStepsPill), read from the page: what waits comes before any count.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { NewStepsPill } from "./NewStepsPill.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("says what waits before any count, and nothing when there is nothing", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const words = async (count: number, waiting: boolean) => {
    await act(async () =>
      root.render(<NewStepsPill count={count} waiting={waiting} onFollow={() => undefined} />),
    );
    return host.textContent;
  };
  expect(await words(3, true)).toBe("↓ Waiting for you");
  expect(await words(0, true)).toBe("↓ Waiting for you");
  expect(await words(3, false)).toBe("↓ 3 new steps");
  expect(await words(1, false)).toBe("↓ 1 new step");
  expect(await words(0, false)).toBe("");
  await act(async () => root.unmount());
});
