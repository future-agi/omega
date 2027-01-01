import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { ServerNow } from "../../server-state.js";
import { defaultTuiTheme } from "../theme.js";
import {
  addedServerQuestion,
  connectorThings,
  hookThings,
  pluginThings,
  serverThings,
  skillThings,
  type Things,
} from "../things.js";
import { ThingsScreen } from "./ThingsScreen.js";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
const ESC = "\u001b";
const wait = () => new Promise((resolve) => setTimeout(resolve, 60));

function open(things: Things, onText = vi.fn()) {
  const onClose = vi.fn();
  const view = render(
    <ThingsScreen
      theme={defaultTuiTheme}
      things={things}
      columns={100}
      rows={40}
      onClose={onClose}
      onText={onText}
    />,
  );
  return {
    onClose,
    text: () => view.lastFrame() ?? "",
    press: async (...keys: string[]) => {
      for (const key of keys) {
        view.stdin.write(key);
        await wait();
      }
    },
  };
}

function host() {
  return { run: vi.fn(), write: vi.fn(), asText: vi.fn(), signIn: vi.fn() };
}

const servers: readonly ServerNow[] = [
  { name: "tickets", state: "works", tools: 3, isRemote: false },
  { name: "notion", state: "sign-in", tools: 0, isRemote: true },
  {
    name: "database",
    state: "broken",
    tools: 0,
    isRemote: false,
    why: "It stops as soon as it is started.",
    said: "Cannot find module 'gone.mjs'",
  },
];

describe("the list of connected tools", () => {
  it("says how each one is, and opens it with the most useful line marked", async () => {
    const does = host();
    const { text, press, onClose } = open(serverThings(servers, does));
    expect(text()).toMatch(/❯ tickets +works · 3 tools/u);
    expect(text()).toMatch(/notion +wants you to sign in/u);
    expect(text()).toMatch(/database +does not work/u);
    await press(DOWN, ENTER);
    expect(text()).toMatch(/❯ Sign in +opens your browser/u);
    await press(ENTER);
    expect(does.signIn).toHaveBeenCalledWith("notion");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says why one does not work and offers the next step; Esc goes back to its line", async () => {
    const does = host();
    const { text, press } = open(serverThings(servers, does));
    await press(DOWN, DOWN, ENTER);
    expect(text()).toContain("It stops as soon as it is started.");
    expect(text()).toContain("It says: Cannot find module 'gone.mjs'");
    await press(ESC);
    expect(text()).toMatch(/❯ database/u);
    await press(ENTER, ENTER);
    expect(does.run).toHaveBeenCalledWith("/mcp reconnect database");
  });

  it("gives the settings of a plugin's server to the plugin", async () => {
    const does = host();
    const { text, press } = open(serverThings([{ ...servers[0]!, plugin: "acme.tickets" }], does));
    await press(ENTER);
    expect(text()).toContain("It came with the plugin acme.tickets.");
    expect(text()).not.toContain("Turn it off");
  });

  it("offers something to connect when there is nothing, and text begins a message", async () => {
    const does = host();
    const onText = vi.fn();
    const { text, press } = open(serverThings([], does), onText);
    expect(text()).toContain("Nothing is connected yet.");
    await press("w");
    expect(onText).toHaveBeenCalledWith("w", false);
    const again = open(serverThings([], does));
    await again.press(ENTER);
    expect(does.run).toHaveBeenCalledWith("/connect");
  });
});

describe("a server that was just added", () => {
  it("is used at once, by choice, or from the next start on", async () => {
    const does = { run: vi.fn(), later: vi.fn() };
    const ask = () => open(addedServerQuestion("maps", ["find", "route"], does));
    const { text, press } = ask();
    expect(text()).toContain("maps answers. Use it in this chat?");
    expect(text()).toContain("It has 2 tools: find, route.");
    await press(ENTER);
    await ask().press(DOWN, ENTER);
    expect(does.run.mock.calls).toEqual([["/mcp reconnect maps"], ["/mcp tools maps"]]);
    await ask().press(ESC);
    expect(does.later).toHaveBeenCalledWith("maps is saved. Omega uses it from the next start on.");
  });
});

describe("the other lists", () => {
  const app = (id: string, label: string, connected: boolean) =>
    ({
      id,
      label,
      connected,
      summary: `work in ${label}`,
      auth: "api_key",
      category: "dev",
      publisher: "vendor",
      server: {},
    }) as const;

  it("finds an app by typing, and connects it", async () => {
    const does = host();
    const apps = Array.from({ length: 12 }, (_, at) => app(`app-${at}`, `App ${at}`, at === 5));
    const { text, press } = open(connectorThings([...apps, app("linear", "Linear", false)], does));
    expect(text()).toMatch(/❯ App 5 +in your connected tools/u);
    await press("lin", ENTER);
    expect(text()).toContain("You need a key of it.");
    await press(ENTER);
    expect(does.run).toHaveBeenCalledWith("/connect linear");
  });

  it("begins a message with a skill, and says which skills wait for the trust of the folder", async () => {
    const does = host();
    const skills = {
      used: [{ name: "tidy-tests", description: "Clean up a test", source: "~/a/SKILL.md" }],
      waiting: [{ name: "release-notes", source: ".omega/skills/release-notes/SKILL.md" }],
    };
    const { text, press } = open(skillThings(skills, does));
    expect(text()).toMatch(/release-notes +not used, you have not trusted this folder/u);
    await press(ENTER, ENTER);
    expect(does.write).toHaveBeenCalledWith("@tidy-tests ");
  });

  it("says when a hook runs, and why it does not", async () => {
    const does = host();
    const hook = {
      event: "Stop",
      name: "run the tests",
      matchers: ["*"],
      command: "npm test",
      timeoutMs: 1,
      enabled: true,
    } as const;
    const found = {
      ok: true,
      trusted: false,
      skipped: "untrusted_workspace",
      configPath: "",
      totalHooks: 1,
      hooksByEvent: new Map([["Stop" as const, [hook]]]),
    } as const;
    const { text, press } = open(hookThings(found, does));
    expect(text()).toContain("Not used now: you have not said that you trust this folder.");
    await press(ENTER);
    expect(text()).toContain("Runs when Omega is done: npm test");
    await press(ENTER);
    expect(does.run).toHaveBeenCalledWith("/trust");
  });

  it("turns a plugin off, and leads to what changed in one that is not started", async () => {
    const does = host();
    const plugin = { id: "acme.count", name: "Count", version: "1.0.0", description: "Counts words.", isOn: true };
    const on = open(pluginThings([plugin], does));
    await on.press(ENTER);
    expect(on.text()).toContain("Turn it off");
    await on.press(ENTER);
    expect(does.run).toHaveBeenCalledWith("/plugins disable acme.count");
    const changed = open(pluginThings([{ ...plugin, isChanged: true }], does));
    expect(changed.text()).toContain("changed, not started");
    await changed.press(ENTER);
    await changed.press(ENTER);
    expect(does.run).toHaveBeenLastCalledWith("/plugins update acme.count");
  });

  it("leads on from an empty list of plugins", async () => {
    const does = host();
    const { text, press } = open(pluginThings([], does));
    expect(text()).toContain("No plugins yet.");
    await press(ENTER);
    expect(does.run).toHaveBeenCalledWith("/mcp");
  });
});
