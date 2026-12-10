// @vitest-environment jsdom
// In-product orientation, Help button, global `?` shortcut, and Studio guide links (OME-1547).
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "./Header.js";
import { HelpSheet } from "./HelpSheet.js";
import { HOME_ORIENTATION_KEY, STUDIO_GUIDE_URL } from "./help-content.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function mount(element: JSX.Element): HTMLDivElement {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
  act(() => { root.render(element); });
  return host;
}

describe("Studio in-product Help & orientation (OME-1547)", () => {
  it("Header renders the persistent Help button when onHelp is provided and omits it when absent", () => {
    const onHelp = vi.fn();
    const withHelp = mount(
      <Header project="demo" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} onHelp={onHelp} />
    );
    const helpBtn = withHelp.querySelector<HTMLButtonElement>('[data-testid="header-help"]');
    expect(helpBtn).not.toBeNull();
    expect(helpBtn!.getAttribute("aria-label")).toContain("?");
    act(() => { helpBtn!.click(); });
    expect(onHelp).toHaveBeenCalledTimes(1);

    const withoutHelp = mount(
      <Header project="demo" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} />
    );
    expect(withoutHelp.querySelector('[data-testid="header-help"]')).toBeNull();
  });

  it("HelpSheet exposes the live Studio guide link, concept glossary, and Home + Workspace shortcuts", () => {
    const close = vi.fn();
    const host = mount(<HelpSheet close={close} />);
    const guide = host.querySelector<HTMLAnchorElement>('[data-testid="help-guide-link"]');
    expect(guide).not.toBeNull();
    expect(guide!.getAttribute("href")).toBe(STUDIO_GUIDE_URL);
    expect(guide!.getAttribute("target")).toBe("_blank");
    expect(host.querySelector('[data-testid="help-glossary"]')!.textContent).toContain("Pause points (⏸)");
    expect(host.querySelector('[data-testid="help-glossary"]')!.textContent).toContain("Offline echo model");
    expect(host.querySelector('[data-testid="help-home-shortcuts"]')!.textContent).toContain("?");
    expect(host.querySelector('[data-testid="help-entry-shortcuts"]')!.textContent).toContain("Mod+Enter");
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="help-sheet-close"]')!.click(); });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("HOME_ORIENTATION_KEY scopes dismissal per project", () => {
    expect(HOME_ORIENTATION_KEY("alpha")).not.toBe(HOME_ORIENTATION_KEY("beta"));
    expect(HOME_ORIENTATION_KEY("alpha")).toContain("alpha");
  });
});
