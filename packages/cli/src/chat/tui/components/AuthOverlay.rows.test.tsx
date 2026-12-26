import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  AUTH_METHODS,
  AuthOverlay,
  OAUTH_PROVIDER_METHODS,
  vendorToReuseMethod,
} from "./AuthOverlay.js";
import { reusableLoginLabel, type ReusableLoginEntry } from "../../reusable-login.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";

/** What a person reads: the rows on screen, by their number. */
function rowsOnScreen(frame: string | undefined): ReadonlyMap<string, string> {
  const rows = new Map<string, string>();
  for (const line of (frame ?? "").split("\n")) {
    const row = /(?:❯|\s)\s+(\d)\. (.+?)\s*│?\s*$/u.exec(line);
    if (row !== null) {
      rows.set(row[1]!, row[2]!);
    }
  }
  return rows;
}

const FOUND: readonly ReusableLoginEntry[] = [
  { vendor: "codex", source: "file" },
  { vendor: "claude-code", source: "binary-unchecked" },
  { vendor: "github-copilot", source: "file" },
];
/** Every set of sign-ins that can be found on a computer, the empty one included. */
const SETS = Array.from({ length: 2 ** FOUND.length }, (_, bits) =>
  FOUND.filter((_entry, i) => (bits & (1 << i)) !== 0),
);

/** The method a label stands for, without asking the menu how it orders its rows. */
function methodOf(label: string): string {
  const known = AUTH_METHODS.find((entry) => entry.label === label);
  if (known !== undefined) {
    return known.method;
  }
  const found = FOUND.find((entry) => label.endsWith(` ${reusableLoginLabel(entry.vendor)} login`));
  if (found === undefined) {
    throw new Error(`no method for the row "${label}"`);
  }
  return vendorToReuseMethod(found.vendor);
}

describe("the login menu chooses the row that is on screen", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = (found: readonly ReusableLoginEntry[], openedItself: boolean) => {
    const onChoose = vi.fn();
    const view = render(
      <AuthOverlay
        theme={defaultTuiTheme}
        onChoose={onChoose}
        openedItself={openedItself}
        {...(found.length > 0 ? { detectedReusables: found } : {})}
      />,
    );
    return { ...view, onChoose };
  };
  const expectChosen = async (menu: ReturnType<typeof open>, method: string): Promise<void> => {
    if (method === "oauth") {
      await vi.waitFor(() =>
        expect(menu.lastFrame()).toContain("sign in with a subscription / OAuth"),
      );
      expect(menu.onChoose).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([[method]]));
    }
    menu.unmount();
  };
  const name = (found: readonly ReusableLoginEntry[]): string =>
    found.map((entry) => entry.vendor).join(", ") || "nothing";

  it.each(SETS.map((found) => [name(found), found] as const))(
    "by its digit and by arrows and Enter, with found sign-ins: %s",
    async (_name, found) => {
      const first = open(found, false);
      const rows = rowsOnScreen(first.lastFrame());
      first.unmount();
      expect(rows.size).toBe(
        found.length > 0 ? AUTH_METHODS.length - 1 + found.length : AUTH_METHODS.length,
      );
      for (const entry of found) {
        expect([...rows.values()].map(methodOf)).toContain(vendorToReuseMethod(entry.vendor));
      }
      for (const [digit, label] of rows) {
        const byDigit = open(found, false);
        byDigit.stdin.write(digit);
        await expectChosen(byDigit, methodOf(label));

        const byArrows = open(found, false);
        for (let i = 1; i < Number(digit); i++) {
          byArrows.stdin.write("\u001b[B");
          await pause(10);
        }
        if (digit !== "1") {
          await vi.waitFor(() =>
            expect(byArrows.lastFrame()).toMatch(new RegExp(`❯\\s+${digit}\\. `, "u")),
          );
        }
        byArrows.stdin.write("\r");
        await expectChosen(byArrows, methodOf(label));
      }
    },
  );

  it("by its digit when the menu opened by itself, with every sign-in found", async () => {
    const first = open(FOUND, true);
    const rows = rowsOnScreen(first.lastFrame());
    first.unmount();
    for (const [digit, label] of rows) {
      const menu = open(FOUND, true);
      await pause(CONSENT_SHORTCUT_ARM_MS + 200);
      menu.stdin.write(digit);
      await expectChosen(menu, methodOf(label));
    }
  }, 30_000);

  it("by its digit in the list of subscriptions, after found sign-ins", async () => {
    const first = render(
      <AuthOverlay
        theme={defaultTuiTheme}
        onChoose={vi.fn()}
        detectedReusables={FOUND}
        initialStep="oauth-providers"
      />,
    );
    const rows = rowsOnScreen(first.lastFrame());
    first.unmount();
    expect(rows.size).toBe(Math.min(9, OAUTH_PROVIDER_METHODS.length)); // a digit reaches the first nine rows
    for (const [digit, label] of rows) {
      const onChoose = vi.fn();
      const menu = render(
        <AuthOverlay
          theme={defaultTuiTheme}
          onChoose={onChoose}
          detectedReusables={FOUND}
          initialStep="oauth-providers"
        />,
      );
      menu.stdin.write(digit);
      const expected = OAUTH_PROVIDER_METHODS.find((entry) => entry.label === label)?.method;
      expect(expected).toBeDefined();
      await vi.waitFor(() => expect(onChoose.mock.calls).toEqual([[expected]]));
      menu.unmount();
    }
  });
});
