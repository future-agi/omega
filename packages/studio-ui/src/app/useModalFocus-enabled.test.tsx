// useModalFocus with enabled false (a list shown as a page, not a sheet): no key handler, and leaving does not move focus.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { useModalFocus } from "./useModalFocus.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

afterEach(() => { vi.unstubAllGlobals(); });

function Probe(props: { readonly enabled?: boolean }) {
  useModalFocus(createRef<HTMLElement>(), () => undefined, ...(props.enabled === undefined ? [] : [props.enabled]));
  return null;
}

describe("useModalFocus's enabled flag", () => {
  it("listens for keys and gives focus back when enabled (the default), and does neither when not", () => {
    class Element { focus = vi.fn(); isConnected = true; }
    vi.stubGlobal("HTMLElement", Element);
    const before = new Element();
    const doc = { activeElement: before, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal("document", doc);

    const on = new ActionHost(() => <Probe />);
    expect(doc.addEventListener).toHaveBeenCalledTimes(1);
    on.unmount();
    expect(before.focus).toHaveBeenCalledTimes(1);

    const off = new ActionHost(() => <Probe enabled={false} />);
    off.unmount();
    expect(doc.addEventListener).toHaveBeenCalledTimes(1);
    expect(before.focus).toHaveBeenCalledTimes(1);
  });
});
