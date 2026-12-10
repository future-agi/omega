// @vitest-environment jsdom
// The caller popover offers both "Use a different key" and "Sign out" for every caller. Sign out alone signs this tab out, and the
// sign-in page this tab reloads into says what happened and how to get back in, once; Use a different key keeps this sign-in and asks
// for the new key in the popover. Deterministic component interactions; not browser evidence.
import type { StudioCaller } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function mount(): Root {
  host = document.createElement("div");
  document.body.append(host);
  return root = createRoot(host);
}
/** The gate after a reload: a fresh page (fresh modules) behind omega serve with a project sign-in, and no key. */
async function gateAfterReload(): Promise<HTMLElement> {
  vi.resetModules();
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: "no identity" } }), { status: 401 }))));
  const { StudioConnection } = await import("./connection.js");
  const { ConnectionProvider } = await import("./ConnectionProvider.js");
  const { ReconnectView } = await import("./ReconnectView.js");
  const connection = new StudioConnection(window.location.origin, undefined);
  await connection.probe();
  await act(async () => mount().render(<ConnectionProvider connection={connection}><ReconnectView overlay={false} /></ConnectionProvider>));
  return host!;
}
const note = (page: HTMLElement) => page.querySelector('[data-testid="gate-signed-out"]')?.textContent;

describe("sign out and use a different key", () => {
  it("offers both actions for each kind; after Sign out the page says what happened once, and Use a different key signs nothing out", async () => {
    const { CallerPopover } = await import("./CallerPopover.js");
    for (const caller of [{ name: "Ada Lovelace", kind: "user" }, { name: "ci", kind: "key" }, null] as Array<StudioCaller | null>) {
      const signOut = vi.fn();
      await act(async () => mount().render(<CallerPopover caller={caller} capabilities={[]} close={() => undefined} signOut={signOut} />));
      const words = [...host!.querySelectorAll(".caller-popover-actions button")].map((button) => button.textContent);
      expect(words).toEqual(["Use a different key", "Sign out", "Close"]);
      act(() => root?.unmount()); host?.remove();
    }

    let signOut = vi.fn();
    await act(async () => mount().render(<CallerPopover caller={{ name: "Ada Lovelace", kind: "user" }} capabilities={[]} close={() => undefined} signOut={signOut} />));
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="caller-sign-out"]')!.click());
    // Sign out waits for the popover's history entry to come off (use-back-closes.ts) before it signs out.
    await vi.waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
    act(() => root?.unmount()); host?.remove();
    let page = await gateAfterReload();
    expect(note(page)).toBe("You signed out. To sign back in, open your Studio link again or paste your key below.");
    act(() => root?.unmount()); host?.remove();
    // Read once: a later page in this tab says nothing about it.
    page = await gateAfterReload();
    expect(note(page)).toBeUndefined();
    act(() => root?.unmount()); host?.remove();

    const { CallerPopover: Again } = await import("./CallerPopover.js");
    signOut = vi.fn();
    await act(async () => mount().render(<Again caller={{ name: "ci", kind: "key" }} capabilities={[]} close={() => undefined} signOut={signOut} />));
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="caller-switch-key"]')!.click());
    expect(signOut).not.toHaveBeenCalled();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("caller-key-field");
    act(() => root?.unmount()); host?.remove();
    page = await gateAfterReload();
    expect(note(page)).toBeUndefined();
  });
});
