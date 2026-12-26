import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicProviderSummary } from "../../../auth/keyring.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { AuthProvidersOverlay } from "./AuthProvidersOverlay.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const [UP, DOWN, ENTER, ESC] = ["\u001b[A", "\u001b[B", "\r", "\u001b"];
const login = (
  provider: PublicProviderSummary["provider"],
  label: string,
  more: Partial<PublicProviderSummary> = {},
): PublicProviderSummary => ({
  provider,
  label,
  connected: true,
  active: false,
  hasRefreshToken: false,
  expired: false,
  ...more,
});

function open() {
  const [onSwitch, onRefresh, onRemove, onClose] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
  const view = render(
    <AuthProvidersOverlay
      theme={defaultTuiTheme}
      providers={[
        login("future-agi", "Future AGI Gateway", { active: true }),
        login("openai", "OpenAI", { hasRefreshToken: true }),
        login("anthropic", "Anthropic", { connected: false }),
      ]}
      activeProvider="future-agi"
      {...{ onSwitch, onRefresh, onRemove, onClose }}
    />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  const press = async (key: string, shows: string): Promise<void> => {
    view.stdin.write(key);
    await vi.waitFor(() => expect(frame()).toContain(shows));
  };
  return { ...view, frame, press, onSwitch, onRefresh, onRemove, onClose };
}

describe("the saved logins", () => {
  it("Enter shows what can be done with the marked login; the first line uses it", async () => {
    const view = open();
    expect(view.frame()).toContain("Enter chooses · Esc back");
    await view.press(DOWN, "❯ OpenAI");
    await view.press(ENTER, "❯ Use this one");
    expect(view.frame()).toContain("Refresh the sign-in");
    expect(view.onSwitch).not.toHaveBeenCalled();
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onSwitch).toHaveBeenCalledWith("openai"));
  });

  it("removing one is asked with No marked: a held Enter keeps it, Esc goes back one step, its own line removes it", async () => {
    const view = open();
    await view.press(DOWN, "❯ OpenAI");
    await view.press(ENTER, "❯ Use this one");
    await view.press(DOWN, "❯ Refresh the sign-in");
    await view.press(DOWN, "❯ Remove it");
    view.stdin.write(`${ENTER}${ENTER}`);
    await vi.waitFor(() => expect(view.frame()).toContain("❯ No, keep it"));
    expect(view.onRemove).not.toHaveBeenCalled();
    await view.press(ESC, "❯ Use this one");
    await view.press(UP, "❯ Use this one");
    await view.press(DOWN, "❯ Refresh the sign-in");
    await view.press(DOWN, "❯ Remove it");
    await view.press(ENTER, "❯ No, keep it");
    await view.press(DOWN, "❯ Yes, remove OpenAI");
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onRemove).toHaveBeenCalledWith("openai"));
    expect(view.onClose).not.toHaveBeenCalled();
  });

  it("a login that is not connected offers only what can be done, and the letters from before still work", async () => {
    const view = open();
    await view.press(DOWN, "❯ OpenAI");
    await view.press(DOWN, "❯ Anthropic");
    await view.press(ENTER, "❯ Use this one");
    expect(view.frame()).not.toMatch(/Refresh the sign-in|Remove it/u);
    view.stdin.write(ESC);
    await vi.waitFor(() => expect(view.frame()).not.toContain("Use this one"));
    for (const [key, called] of [
      ["s", view.onSwitch],
      ["r", view.onRefresh],
      ["d", view.onRemove],
    ] as const) {
      view.stdin.write(key);
      await vi.waitFor(() => expect(called).toHaveBeenCalledWith("anthropic"));
    }
    view.stdin.write(ESC);
    await vi.waitFor(() => expect(view.onClose).toHaveBeenCalledTimes(1));
  });
});
