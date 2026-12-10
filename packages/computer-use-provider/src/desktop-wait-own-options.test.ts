import { afterEach, describe, expect, it } from "vitest";

import { waitForStillScreen, waitForWindowTitle } from "./desktop-wait.js";

/** An option that only Object.prototype holds does not change a wait (the rule the rest of the desktop options follow). */
afterEach(() => {
  delete (Object.prototype as Record<string, unknown>).intervalMs;
  delete (Object.prototype as Record<string, unknown>).stableMs;
});

describe("wait options read their own fields", () => {
  it("F2P-WAIT-OWN-OPTIONS: an inherited intervalMs does not slow waitForStillScreen", async () => {
    Object.defineProperty(Object.prototype, "intervalMs", { value: 60_000, configurable: true, writable: true });
    const png = new Uint8Array([1, 2, 3]);
    const result = await waitForStillScreen(async () => png, { timeoutMs: 2000, stableMs: 0 });
    expect(result.screenshots).toBeGreaterThanOrEqual(2);
  });

  it("F2P-WAIT-OWN-OPTIONS: an inherited intervalMs does not slow waitForWindowTitle", async () => {
    Object.defineProperty(Object.prototype, "intervalMs", { value: 60_000, configurable: true, writable: true });
    let looks = 0;
    const found = await waitForWindowTitle(async () => (++looks < 2 ? [] : ["Terminal"]), "Term", { timeoutMs: 2000 });
    expect(found.title).toBe("Terminal");
  });
});
