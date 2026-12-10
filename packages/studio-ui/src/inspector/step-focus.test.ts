// Node-only focus stand-ins, as in useModalFocus.test.ts; native focus/layout stays covered by mobile-panels.e2e.test.ts.
import { describe, expect, it, vi } from "vitest";
import { restoreStepFocus } from "./StepView.js";

function fixture() {
  const doc = { body: {} as HTMLElement, activeElement: null as Element | null };
  doc.activeElement = doc.body;
  function element(options: { connected?: boolean; hidden?: boolean; disabled?: boolean; hiddenMap?: boolean } = {}) {
    const focus = vi.fn((_options?: FocusOptions) => {
      if (node.isConnected && !node.hidden && !node.disabled) doc.activeElement = node as unknown as HTMLElement;
    });
    const node = {
      ownerDocument: doc as unknown as Document,
      isConnected: options.connected ?? true,
      hidden: options.hidden ?? false,
      disabled: options.disabled ?? false,
      closest: (selector: string): object | null => options.hiddenMap && selector === '[data-testid="map-pane"][hidden]' ? node : null,
      focus
    };
    return { node, dom: node as unknown as HTMLElement, focus };
  }
  const heading = element(), map = element();
  return { doc, element, heading, map };
}

describe("step view focus restoration", () => {
  it.each(["step row", "node card", "link"])("restores the connected %s opener without scrolling", () => {
    const { doc, element, heading, map } = fixture();
    const opener = element();
    restoreStepFocus(opener.dom, heading.dom, map.dom);
    expect(doc.activeElement).toBe(opener.dom);
    expect(opener.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(heading.focus).not.toHaveBeenCalled();
    expect(map.focus).not.toHaveBeenCalled();
  });

  it("restores a retained story row once the story is visible again", () => {
    const { doc, element, heading, map } = fixture();
    const opener = element({ hidden: true });
    opener.node.hidden = false; // EntryView restores after the commit that reveals the story.
    restoreStepFocus(opener.dom, heading.dom, map.dom);
    expect(doc.activeElement).toBe(opener.dom);
  });

  it("uses the story heading when the opener was removed", () => {
    const { doc, element, heading, map } = fixture();
    const opener = element({ connected: false, hidden: true, hiddenMap: true });
    restoreStepFocus(opener.dom, heading.dom, map.dom);
    expect(doc.activeElement).toBe(heading.dom);
    expect(heading.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(opener.focus).not.toHaveBeenCalled();
    expect(map.focus).not.toHaveBeenCalled();
  });

  it("uses the story heading for a deep link with no opener", () => {
    const { doc, heading, map } = fixture();
    restoreStepFocus(null, heading.dom, map.dom);
    expect(doc.activeElement).toBe(heading.dom);
  });

  it("does not treat body as a usable opener", () => {
    const { doc, heading, map } = fixture();
    restoreStepFocus(doc.body, heading.dom, map.dom);
    expect(doc.activeElement).toBe(heading.dom);
  });

  it("returns to Map when the connected node opener is in the hidden narrow map", () => {
    const { doc, element, heading, map } = fixture();
    const opener = element({ hidden: true, hiddenMap: true });
    restoreStepFocus(opener.dom, heading.dom, map.dom);
    expect(doc.activeElement).toBe(map.dom);
    expect(map.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(heading.focus).not.toHaveBeenCalled();
  });

  it("uses the heading if a hidden map's Map control is no longer available", () => {
    const { doc, element, heading } = fixture();
    const opener = element({ hidden: true, hiddenMap: true });
    restoreStepFocus(opener.dom, heading.dom, null);
    expect(doc.activeElement).toBe(heading.dom);
  });

  it.each([{ hidden: true }, { disabled: true }])("falls back when a connected opener cannot take focus: %j", (options) => {
    const { doc, element, heading, map } = fixture();
    restoreStepFocus(element(options).dom, heading.dom, map.dom);
    expect(doc.activeElement).toBe(heading.dom);
    expect(map.focus).not.toHaveBeenCalled();
  });

  it("does not steal focus from a different control selected while closing", () => {
    const { doc, element, heading, map } = fixture();
    const opener = element(), other = element();
    doc.activeElement = other.dom;
    restoreStepFocus(opener.dom, heading.dom, map.dom);
    expect(doc.activeElement).toBe(other.dom);
    expect(opener.focus).not.toHaveBeenCalled();
    expect(heading.focus).not.toHaveBeenCalled();
    expect(map.focus).not.toHaveBeenCalled();
  });

  it("does nothing when the workspace and all return targets are gone", () => {
    const { doc } = fixture();
    expect(() => restoreStepFocus(null, null, null)).not.toThrow();
    expect(doc.activeElement).toBe(doc.body);
  });
});
