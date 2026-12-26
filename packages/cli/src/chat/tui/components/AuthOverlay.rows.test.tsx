import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { ReusableLoginEntry } from "../../reusable-login.js";
import { OAUTH_PROVIDER_MENU_ENTRIES } from "../auth-menu-offers.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { AuthOverlay, connectMethods, PLAN_METHODS, type AuthOverlayProps } from "./AuthOverlay.js";

const DOWN = "\u001b[B";
const ESC = "\u001b";
const FOUND: readonly ReusableLoginEntry[] = [
  { vendor: "codex", source: "file" },
  { vendor: "claude-code", source: "binary-unchecked" },
  { vendor: "github-copilot", source: "file" },
];
const SERVERS = [
  { vendor: "ollama", label: "Ollama (local)" },
  { vendor: "lmstudio", label: "LM Studio (local)" },
];
/** Every set of sign-ins that can be found on a computer, the empty one included. */
const SETS = Array.from({ length: 2 ** FOUND.length }, (_, bits) => FOUND.filter((_entry, i) => (bits & (1 << i)) !== 0));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function open(props: Partial<AuthOverlayProps> = {}) {
  const onChoose = vi.fn();
  const onCancel = vi.fn();
  const element = (more: Partial<AuthOverlayProps> = {}) => <AuthOverlay theme={defaultTuiTheme} columns={80} terminalRows={24} onChoose={onChoose} onCancel={onCancel} {...props} {...more} />;
  const view = render(element());
  const frame = () => view.lastFrame() ?? "";
  return { ...view, onChoose, onCancel, frame, again: (more: Partial<AuthOverlayProps>) => view.rerender(element(more)), sees: (text: string) => vi.waitFor(() => expect(frame()).toContain(text)) };
}
const marked = (frame: string): string => frame.split("\n").find((line) => line.includes("❯"))?.replace("❯", "").trim() ?? "";
/** The lines between the title and the hint. */
const choices = (frame: string): readonly string[] =>
  frame.split("\n").slice(1).map((line) => line.replace("❯", "").trim()).filter((line) => line !== "" && line !== "Connect a model" && !line.startsWith("Enter chooses"));

describe("the ways to connect", () => {
  it("are what can work on this computer, in plain words", () => {
    const { frame } = open();
    expect(choices(frame())).toEqual(["Sign in with ChatGPT, Claude or another account", "Paste an API key", "Another service with its own address", "Future AGI gateway"]);
    expect(marked(frame())).toBe("Sign in with ChatGPT, Claude or another account");
    expect(frame()).not.toMatch(/connect\.json|0600|OAuth|provider|omega /u);
    expect(frame()).not.toMatch(/[│╭╰]/u);
  });

  it("name the logins and the servers that were found; never more than nine rows", () => {
    const { frame } = open({ detectedReusables: FOUND, localServers: SERVERS });
    expect(choices(frame())).toEqual([
      "Sign in with ChatGPT, Claude or another account",
      "Paste an API key",
      "Use a login found on this computer: Codex, Claude Code, GitHub Copilot",
      "Use a model on this computer: Ollama, LM Studio",
      "Another service with its own address",
      "Future AGI gateway",
    ]);
    expect(frame().split("\n").filter((line) => line.trim() !== "").length).toBeLessThanOrEqual(9);
    expect(Math.max(...frame().split("\n").map((line) => line.length))).toBeLessThanOrEqual(80);
  });

  it.each(SETS.map((found) => [found.map(({ vendor }) => vendor).join(", ") || "nothing", found] as const))("each line is taken by arrows and Enter, with found logins: %s", async (_name, found) => {
    for (const [index, { method, label }] of connectMethods(found, SERVERS.slice(0, 1)).entries()) {
      const menu = open({ detectedReusables: found, localServers: SERVERS.slice(0, 1) });
      for (let i = 0; i < index; i += 1) {
        menu.stdin.write(DOWN);
        await pause(5);
      }
      await vi.waitFor(() => expect(marked(menu.frame())).toBe(label));
      menu.stdin.write("\r");
      if (method === "oauth") await menu.sees("Which account do you have?");
      else if (method === "reuse") await menu.sees("Which login?");
      else await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([[method]]));
      menu.unmount();
    }
  });

  it("one of several found logins is chosen by name; Esc is one step back, to its line", async () => {
    const menu = open({ detectedReusables: FOUND });
    menu.stdin.write(DOWN);
    menu.stdin.write(DOWN);
    menu.stdin.write("\r");
    await menu.sees("your ChatGPT plan");
    menu.stdin.write(ESC);
    await menu.sees("Connect a model");
    expect(marked(menu.frame())).toMatch(/^Use a login found on this computer/u);
    expect(menu.onCancel).not.toHaveBeenCalled();
    menu.stdin.write("\r");
    await menu.sees("Which login?");
    menu.stdin.write(DOWN);
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["reuse-claude-code"]]));
  });

  it("one of several servers is chosen by name", async () => {
    const menu = open({ localServers: SERVERS });
    menu.stdin.write(DOWN);
    menu.stdin.write(DOWN);
    menu.stdin.write("\r");
    await menu.sees("Which one?");
    menu.stdin.write(DOWN);
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["local:lmstudio"]]));
  });

  it("a server that answers late adds its line and leaves the mark, and Enter, where they are", async () => {
    const menu = open();
    menu.stdin.write(DOWN);
    menu.stdin.write(DOWN);
    await vi.waitFor(() => expect(marked(menu.frame())).toBe("Another service with its own address"));
    menu.again({ localServers: SERVERS });
    await menu.sees("Ollama");
    expect(marked(menu.frame())).toBe("Another service with its own address");
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["own-address"]]));
  });

  it("a step back marks the way that was chosen, a plan in the list of plans", async () => {
    expect(marked(open({ startAt: "apikey" }).frame())).toBe("Paste an API key");
    const plans = open({ startAt: "oauth-github-copilot" });
    expect(marked(plans.frame())).toBe("GitHub Copilot");
    plans.stdin.write(ESC);
    await plans.sees("Connect a model");
    expect(marked(plans.frame())).toBe("Sign in with ChatGPT, Claude or another account");
  });

  it("a number still takes the line in its place, also when the menu opened by itself", async () => {
    for (const [index, { method }] of connectMethods().entries()) {
      if (method === "oauth") continue;
      const menu = open({ openedItself: true });
      await pause(CONSENT_SHORTCUT_ARM_MS + 200);
      menu.stdin.write(`${index + 1}`);
      await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([[method]]));
      menu.unmount();
    }
  }, 30_000);

  it("Enter pressed again at once is no typing: the menu still takes it", async () => {
    const menu = open({ openedItself: true, startAt: "own-address" });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    menu.stdin.write("\r");
    await pause(120);
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["own-address"]]));
  });
});

describe("the plans", () => {
  it("have every sign-in that Omega knows, and the Anthropic Console", () => {
    const methods = PLAN_METHODS.map(({ method }) => method);
    for (const { method } of OAUTH_PROVIDER_MENU_ENTRIES) expect(methods).toContain(method);
    expect(methods).toContain("browser-anthropic");
    expect(new Set(methods).size).toBe(methods.length);
    expect(PLAN_METHODS[0]?.label).toBe("ChatGPT (OpenAI)");
  });

  it("each one is found by its name and taken with Enter", async () => {
    for (const { method, label } of PLAN_METHODS) {
      const menu = open();
      menu.stdin.write("\r");
      await menu.sees("Which account do you have?");
      menu.stdin.write(label);
      await menu.sees("Search:");
      menu.stdin.write("\r");
      await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([[method]]));
      menu.unmount();
    }
  }, 30_000);

  it("say what has to be there first", async () => {
    const menu = open({ startAt: "claude-code", columns: 120 });
    expect(menu.frame()).toContain("needs the claude program on this computer");
  });
});
