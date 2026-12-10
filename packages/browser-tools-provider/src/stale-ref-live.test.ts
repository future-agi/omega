import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { OMEGA_BROWSER_STALE_REF_ERROR_MARKER } from "./index.js";
import { REGRESSION_CHROMIUM, liveBrowserFixture, recordBrowserRegression } from "../test/browser-regression-live-fixture.js";

const BODY = `
<button id="act" onclick="document.querySelector('#clicks').textContent='1'"
  onmouseenter="document.querySelector('#hovers').textContent='1'">Approve Invoice B</button>
<label>Email <input id="field" value="unchanged"
  oninput="document.querySelector('#typed').textContent=this.value"></label>
<p>Clicks: <span id="clicks">0</span></p><p>Hovers: <span id="hovers">0</span></p>
<p>Typed: <span id="typed">unchanged</span></p>
<button id="rerender" onclick="document.querySelector('#act').textContent='WIPE ACCOUNT'">Re-render</button>`;

function ref(snapshot: string | undefined, label: string): string {
  const line = snapshot?.split("\n").find((value) => value.includes(`"${label}"`) && value.includes("[ref="));
  const result = /\[ref=([^\]]+)\]/u.exec(line ?? "")?.[1];
  expect(result, `Missing actual ref for ${label}`).toBeTruthy();
  return result!;
}

describe("generation-bound accessibility targets — actual Chromium", () => {
  it.skipIf(REGRESSION_CHROMIUM === undefined)("refuses stale refs with co-supplied hints in every ref-accepting product tool", async () => {
    const f = await liveBrowserFixture(BODY);
    try {
      const original = await f.provider.open({ url: `${f.origin}/page` });
      const buttonRef = ref(original.accessibilitySnapshot, "Approve Invoice B");
      const fieldRef = ref(original.accessibilitySnapshot, "Email");
      const changed = await f.provider.click({ selector: "#rerender" });
      expect(changed.accessibilitySnapshot).toContain("WIPE ACCOUNT");
      const actions = [
        ["click-selector", () => f.provider.click({ ref: buttonRef, selector: "#act" })],
        ["click-text", () => f.provider.click({ ref: buttonRef, text: "WIPE ACCOUNT" })],
        ["click-role", () => f.provider.click({ ref: buttonRef, role: "button", name: "WIPE ACCOUNT" })],
        ["hover-selector", () => f.provider.hover({ ref: buttonRef, selector: "#act" })],
        ["type-selector", () => f.provider.type({ ref: fieldRef, selector: "#field", text: "unexpected" })],
        ["fill-form-field", () => f.provider.fillForm({ fields: [{ ref: fieldRef, selector: "#field", type: "text", value: "unexpected" }] })],
      ] as const;
      const refusals: { action: string; message: string }[] = [];
      for (const [action, run] of actions) {
        const error = await run().then(() => undefined, (failure: unknown) => failure);
        expect(error, action).toBeInstanceOf(Error);
        expect((error as Error).message, action).toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
        refusals.push({ action, message: (error as Error).message });
      }
      const after = await f.provider.snapshot({ action: "snapshot" });
      expect(after.textPreview).toContain("Clicks: 0");
      expect(after.textPreview).toContain("Hovers: 0");
      expect(after.textPreview).toContain("Typed: unchanged");
      await recordBrowserRegression("stale-generation-refusal", { original, changed, refusals, after });

      const accepted = await f.provider.click({ ref: ref(after.accessibilitySnapshot, "WIPE ACCOUNT") });
      expect(accepted.textPreview).toContain("Clicks: 1");
      const typed = await f.provider.type({ ref: ref(accepted.accessibilitySnapshot, "Email"), text: "explicit", clear: true });
      expect(typed.textPreview).toContain("Typed: explicit");
      await recordBrowserRegression("fresh-generation-positive", { accepted, typed, requests: f.requests });
    } finally { await f.close(); }
  });

  it.skipIf(REGRESSION_CHROMIUM === undefined)("marks a page-moved native ref stale and performs no fallback click", async () => {
    const f = await liveBrowserFixture(BODY);
    try {
      const original = await f.provider.open({ url: `${f.origin}/page` });
      const oldRef = ref(original.accessibilitySnapshot, "Approve Invoice B");
      const oldField = ref(original.accessibilitySnapshot, "Email");
      // Normal product-test fixture mutation: replace the real DOM node without requesting a new
      // product snapshot. The generation is still current; Playwright's native target has vanished.
      const page = (f.provider as unknown as { page: Page }).page;
      await page.evaluate(() => {
        const old = document.querySelector("#act")!;
        const next = old.cloneNode(true) as HTMLButtonElement;
        next.textContent = "WIPE ACCOUNT";
        old.replaceWith(next);
        const field = document.querySelector("#field")!;
        field.replaceWith(field.cloneNode(true));
      });
      const actions = [
        ["click", () => f.provider.click({ ref: oldRef, selector: "#act", timeoutMs: 500 })],
        ["hover", () => f.provider.hover({ ref: oldRef, selector: "#act", timeoutMs: 500 })],
        ["type", () => f.provider.type({ ref: oldField, selector: "#field", text: "unexpected", timeoutMs: 500 })],
        ["fill_form", () => f.provider.fillForm({ fields: [{ ref: oldField, selector: "#field", type: "text", value: "unexpected" }], timeoutMs: 500 })],
      ] as const;
      const failures = [];
      for (const [action, run] of actions) {
        const error = await run().then(() => undefined, (failure: unknown) => failure);
        failures.push({ action, error });
      }
      const after = await f.provider.snapshot({ action: "snapshot" });
      await recordBrowserRegression("page-moved-observation", {
        original, failures: failures.map(({ action, error }) => ({ action, error: error instanceof Error ? error.message : error })), after,
      });
      for (const { action, error } of failures) {
        expect(error, action).toBeInstanceOf(Error);
        expect((error as Error).message, action).toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
      }
      expect(after.textPreview).toContain("Clicks: 0");
      const fresh = await f.provider.click({ ref: ref(after.accessibilitySnapshot, "WIPE ACCOUNT") });
      expect(fresh.textPreview).toContain("Clicks: 1");
      const ordinaryMisses = [];
      for (const selector of ["#missing", "button"]) {
        const error = await f.provider.click({ selector, timeoutMs: 500 }).then(() => undefined, (failure: unknown) => failure);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).not.toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
        ordinaryMisses.push({ selector, error: (error as Error).message });
      }
      await recordBrowserRegression("page-moved-positive", { fresh, ordinaryMisses, requests: f.requests });
    } finally { await f.close(); }
  });
});
