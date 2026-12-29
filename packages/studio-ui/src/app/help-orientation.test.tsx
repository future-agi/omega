// @vitest-environment jsdom
// In-product orientation, Help button, global `?` shortcut, and Studio guide links.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Header } from "./Header.js";
import { HelpSheet } from "./HelpSheet.js";
import { HOME_ORIENTATION_KEY, STUDIO_GUIDE_URL } from "./help-content.js";
import { useEntryKeys } from "./useEntryKeys.js";

const SUPPORT_ENTRY = {
  id: "support",
  kind: "agent",
  label: "Support",
  status: "ready",
  runnable: true,
  loadError: null,
  default: true,
  fingerprint: null,
  source: { module: "./support.ts", export: "app" }
} as const;

const makeMockContext = (projectName: string) => {
  const info = {
    project: { name: projectName, source: "manifest", entries: 1, loadErrors: 0, found: [], skipped: [] },
    capabilities: [],
    server: { name: "omega dev", version: "test" }
  };
  return {
    connection: { info, call: async () => undefined, epoch: 1, api: {}, gate: { kind: "ready", info } },
    gate: { kind: "ready", info },
    offerRefused: undefined
  };
};

let homeMockContext = makeMockContext("alpha");
let homeLive = true;
let mockScreen:
  | { readonly kind: "home" }
  | { readonly kind: "graph"; readonly entryId: string; readonly route: { readonly kind: "entry"; readonly entryId: string }; readonly thread: undefined } = {
  kind: "home"
};

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => homeMockContext,
  useOptionalConnection: () => homeMockContext,
  useLive: () => homeLive
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({
    entries: [SUPPORT_ENTRY],
    decisions: [],
    waiting: [],
    runs: [],
    threads: [],
    project: { threads: {} },
    refresh: () => undefined
  })
}));
vi.mock("../drift/DevEvents.js", () => ({
  useDevState: () => ({ worker: "ready", events: [] })
}));
vi.mock("../deployment/DeploymentStopNotice.js", () => ({
  DeploymentStopNotice: () => null,
  DeploymentStopReader: () => null
}));
vi.mock("../connection/ReconnectView.js", () => ({ ReconnectView: () => null }));
vi.mock("../drift/DevStatus.js", () => ({ DevStatus: () => null }));
vi.mock("../changes/ChangesStatus.js", () => ({ ChangesStatus: () => null }));
vi.mock("./DeployAction.js", () => ({ DeployAction: () => null }));
vi.mock("./StopAction.js", () => ({ StopAction: () => null }));
vi.mock("./SchedulesAction.js", () => ({ SchedulesAction: () => null }));
vi.mock("./MonitorAction.js", () => ({ MonitorAction: () => null }));
vi.mock("../theme/theme.js", () => ({
  useTheme: () => ({ choice: "system", resolved: "light", cycle: () => undefined })
}));
vi.mock("../router/useRoute.js", () => ({
  useRoute: () => [{ kind: "home" }, () => undefined] as const
}));
vi.mock("../router/useScreen.js", () => ({
  useScreen: () => mockScreen
}));
vi.mock("../home/useHome.js", () => ({
  useHome: () => ({
    entries: { state: "ready", value: [SUPPORT_ENTRY] },
    lists: { agents: [SUPPORT_ENTRY], attention: [] },
    schemas: new Map(),
    schemaStates: new Map([["support", { state: "ready" }]]),
    retryEntries: () => undefined,
    retrying: false,
    last: new Map(),
    recent: [],
    titles: new Map(),
    now: Date.now(),
    known: true
  })
}));
vi.mock("./entry-screen-chunk.js", () => ({
  EntryScreen: ({ onHelp }: { readonly onHelp?: () => void }) => {
    useEntryKeys({
      primary: () => undefined,
      cancel: () => undefined,
      step: () => undefined,
      node: () => undefined,
      openNode: () => undefined,
      fit: () => undefined,
      escape: () => undefined,
      help: () => {
        onHelp?.();
      }
    });
    return (
      <main data-testid="entry-chat-view">
        <input data-testid="chat-input" aria-label="Chat input" />
        <textarea data-testid="chat-textarea" aria-label="Chat composer" />
        <div data-testid="chat-editable" contentEditable="true" suppressContentEditableWarning />
        <div data-testid="chat-editable-bare" contentEditable={"" as unknown as boolean} suppressContentEditableWarning />
      </main>
    );
  }
}));

import { App } from "./App.js";
import { HomeScreen } from "../home/HomeScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => {
  mockScreen = { kind: "home" };
  homeMockContext = makeMockContext("alpha");
  homeLive = true;
  while (cleanups.length > 0) cleanups.pop()!();
});

function mount(element: JSX.Element): HTMLDivElement {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });
  act(() => {
    root.render(element);
  });
  return host;
}

async function flushLazy(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Studio in-product Help & orientation", () => {
  it("Header renders the persistent Help button when onHelp is provided and omits it when absent", () => {
    const onHelp = vi.fn();
    const withHelp = mount(
      <Header project="demo" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} onHelp={onHelp} />
    );
    const helpBtn = withHelp.querySelector<HTMLButtonElement>('[data-testid="header-help"]');
    expect(helpBtn).not.toBeNull();
    expect(helpBtn!.getAttribute("aria-label")).toContain("?");
    act(() => {
      helpBtn!.click();
    });
    expect(onHelp).toHaveBeenCalledTimes(1);

    const withoutHelp = mount(
      <Header project="demo" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} />
    );
    expect(withoutHelp.querySelector('[data-testid="header-help"]')).toBeNull();
  });

  it("on a phone Help is an item of the header's ☰ menu, and the header's own button leaves the row to the breadcrumb", async () => {
    const onHelp = vi.fn();
    const host = mount(
      <Header project="demo" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} onHelp={onHelp} />
    );
    const menu = host.querySelector<HTMLButtonElement>('[data-testid="header-menu"]')!;
    await act(async () => { menu.click(); });
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="header-menu-help"]')!.click(); });
    expect(onHelp).toHaveBeenCalledTimes(1);
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    // Help gives focus back to a control that is still on the page.
    expect(document.activeElement).toBe(menu);

    const without = mount(
      <Header project="demo" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} />
    );
    expect(without.querySelector('[data-testid="header-menu-help"]')).toBeNull();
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
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="help-sheet-close"]')!.click();
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("HOME_ORIENTATION_KEY scopes dismissal per project", () => {
    expect(HOME_ORIENTATION_KEY("alpha")).not.toBe(HOME_ORIENTATION_KEY("beta"));
    expect(HOME_ORIENTATION_KEY("alpha")).toContain("alpha");
  });

  it("HomeScreen renders orientation strip with guide link and Help button, and dismissal is scoped per project", () => {
    const store = new Map<string, string>();
    const storageStub: Storage = {
      get length() {
        return store.size;
      },
      clear: () => {
        store.clear();
      },
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => {
        store.delete(k);
      },
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      }
    };
    const origStorage = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", { value: storageStub, configurable: true });
    cleanups.push(() => {
      if (origStorage) Object.defineProperty(window, "localStorage", origStorage);
    });
    window.localStorage.removeItem(HOME_ORIENTATION_KEY("alpha"));
    window.localStorage.removeItem(HOME_ORIENTATION_KEY("beta"));

    homeMockContext = makeMockContext("alpha");
    const onHelp = vi.fn();
    const alphaHost = mount(<HomeScreen navigate={() => undefined} onHelp={onHelp} />);
    const strip = alphaHost.querySelector('[data-testid="home-orientation"]');
    expect(strip).not.toBeNull();
    const guideLink = alphaHost.querySelector<HTMLAnchorElement>('[data-testid="home-guide-link"]');
    expect(guideLink?.getAttribute("href")).toBe(STUDIO_GUIDE_URL);

    // Home orientation Help button opens Help
    const homeHelpBtn = alphaHost.querySelector<HTMLButtonElement>('[data-testid="home-help-open"]');
    expect(homeHelpBtn).not.toBeNull();
    act(() => {
      homeHelpBtn!.click();
    });
    expect(onHelp).toHaveBeenCalledTimes(1);

    // Dismiss hides the strip and persists under alpha's per-project key
    act(() => {
      alphaHost.querySelector<HTMLButtonElement>('[data-testid="home-orientation-dismiss"]')!.click();
    });
    expect(alphaHost.querySelector('[data-testid="home-orientation"]')).toBeNull();
    expect(window.localStorage.getItem(HOME_ORIENTATION_KEY("alpha"))).toBe("1");

    // A different project ("beta") on the same origin still sees the orientation strip
    homeMockContext = makeMockContext("beta");
    const betaHost = mount(<HomeScreen navigate={() => undefined} onHelp={onHelp} />);
    expect(betaHost.querySelector('[data-testid="home-orientation"]')).not.toBeNull();
    expect(window.localStorage.getItem(HOME_ORIENTATION_KEY("beta"))).toBeNull();
  });

  it("tells who opened a shared link to look, not to start a chat", () => {
    homeMockContext = makeMockContext("shared");
    Object.assign(homeMockContext.connection.info, { sharedLink: true });
    const host = mount(<HomeScreen navigate={() => undefined} onHelp={() => undefined} />);
    const copy = host.querySelector(".home-orientation-copy")!.textContent;
    expect(copy).toBe("Look at the agents and runs of this project.");
  });

  it("keeps Home's Getting started words and offers no action beside them while the server is stopped", () => {
    homeLive = false;
    const host = mount(<HomeScreen navigate={() => undefined} onHelp={() => undefined} />);
    const strip = host.querySelector('[data-testid="home-orientation"]')!;
    expect(strip.textContent).toContain("New to Omega Studio?");
    expect(strip.querySelectorAll("a, button")).toHaveLength(0);
  });

  it("renders real App + HomeScreen (real useHomeKeys): '?' opens Help on Home, Home Help button works, and '?' is ignored in input, textarea, and contenteditable", async () => {
    mockScreen = { kind: "home" };
    const host = mount(<App />);
    await flushLazy();
    expect(host.querySelector('[data-testid="entries-home"]')).not.toBeNull();

    // Home orientation Help button opens HelpSheet
    const homeHelpBtn = host.querySelector<HTMLButtonElement>('[data-testid="home-help-open"]');
    expect(homeHelpBtn).not.toBeNull();
    act(() => {
      homeHelpBtn!.click();
    });
    await flushLazy();
    expect(host.querySelector('[data-testid="help-guide-link"]')).not.toBeNull();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="help-sheet-close"]')!.click();
    });
    expect(host.querySelector('[data-testid="help-guide-link"]')).toBeNull();

    // Attach real input, textarea, and contenteditable targets inside the rendered Home view
    const homeEl = host.querySelector<HTMLElement>('[data-testid="entries-home"]')!;
    const input = homeEl.appendChild(document.createElement("input"));
    const textarea = homeEl.appendChild(document.createElement("textarea"));
    const editable = homeEl.appendChild(document.createElement("div"));
    editable.setAttribute("contenteditable", "true");
    const bareEditable = homeEl.appendChild(document.createElement("div"));
    bareEditable.setAttribute("contenteditable", "");

    for (const el of [input, textarea, editable, bareEditable]) {
      act(() => {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
      });
      await flushLazy();
      expect(host.querySelector('[data-testid="help-guide-link"]')).toBeNull();
    }

    // An agent's box that holds something takes it as text; an empty one, where Home puts the focus by itself, does not.
    const box = homeEl.appendChild(document.createElement("input"));
    box.dataset.testid = "ask-box";
    for (const [value, opens] of [["Where is it", false], ["", true]] as const) {
      box.value = value;
      act(() => {
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
      });
      await flushLazy();
      expect(host.querySelector('[data-testid="help-guide-link"]') !== null).toBe(opens);
    }
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="help-sheet-close"]')!.click();
    });

    // Pressing '?' outside editable controls on Home opens real HelpSheet
    act(() => {
      homeEl.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
    });
    await flushLazy();
    expect(host.querySelector('[data-testid="help-guide-link"]')).not.toBeNull();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="help-sheet-close"]')!.click();
    });
    expect(host.querySelector('[data-testid="help-guide-link"]')).toBeNull();
  });

  it("renders real App + Entry chat view (real useEntryKeys): '?' opens Help in Chat and is ignored in input, textarea, and contenteditable", async () => {
    mockScreen = {
      kind: "graph",
      entryId: "support",
      route: { kind: "entry", entryId: "support" },
      thread: undefined
    };
    const host = mount(<App />);
    await flushLazy();
    const chatView = host.querySelector<HTMLElement>('[data-testid="entry-chat-view"]');
    expect(chatView).not.toBeNull();

    for (const testId of ["chat-input", "chat-textarea", "chat-editable", "chat-editable-bare"] as const) {
      const el = host.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
      act(() => {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
      });
      await flushLazy();
      expect(host.querySelector('[data-testid="help-guide-link"]'), `entry-chat:${testId}`).toBeNull();
    }

    // Pressing '?' outside editable controls in Entry chat view opens real HelpSheet via real useEntryKeys/App
    act(() => {
      chatView!.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
    });
    await flushLazy();
    expect(host.querySelector('[data-testid="help-guide-link"]')).not.toBeNull();

    // Dispatching '?' on window directly must also not throw on target.closest and must open HelpSheet
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="help-sheet-close"]')!.click();
    });
    expect(host.querySelector('[data-testid="help-guide-link"]')).toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
    });
    await flushLazy();
    expect(host.querySelector('[data-testid="help-guide-link"]')).not.toBeNull();
  });
});
