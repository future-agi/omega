/**
 * OT-FIX-TUI-2 (options truth, section 15): what the full-screen terminal's options DO, read off the
 * real App through stdin, the way someone types them.
 *
 * - `/keymap vim|default` turns vim keys on and off, as `/config keymap=vim|default` already did.
 * - `/config raw=on|off` runs the native `/raw` handler (it used to refuse with a usage line).
 * - `/clear context` starts a fresh conversation (the backend `/new` path); `/clear screen` clears the
 *   view only, as a bare `/clear` does (both used to answer with a usage line).
 * - `/import <path>` and `/import status` reach the backend `/import`, as in line mode (they used to
 *   become a world import of a "tool" named like the path).
 * - `terminalPreferences.vimMode` / `.keymap` in the chat config start the composer with vim keys
 *   when `tui-preferences.json` holds no saved `/vim` choice (they used to be read by reports only).
 * - `--demo` says on screen that it is scripted with no model, prices nothing, and lists its models
 *   as demo rows that are not connected.
 * - The auth menu no longer offers the unproven ChatGPT browser login.
 *
 * Every test is outcome-only: what the screen says, what the controller received, what the App told
 * the controller its display settings are (`syncDisplayPreferences`), what the config files hold.
 * Mounts that read config get a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR; bare mounts use memory stores.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { connectMethods, PLAN_METHODS } from "./components/AuthOverlay.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createDemoTuiController, createMockTuiController } from "./mock-controller.js";
import type {
  ChatTuiController,
  TuiDisplayPreferences,
  TuiEventHandlers,
  TuiModelOption,
  TuiStatus
} from "./types.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const NO_KEYMAP_FILE = { load: () => ({}), save: () => {} };
const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Type a slash line, close the panel it opened, and press Enter (the recipe of App.picker-current). */
async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/(?:· esc(?: dismiss)?|Esc back)\s*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27));
  }
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(/esc dismiss|Enter (?:chooses|sends)/iu);
  });
  await settleInkInput();
  stdin.write("\r");
}

interface Recording extends ChatTuiController {
  readonly synced: TuiDisplayPreferences[];
  readonly dispatched: string[];
  readonly localImports: string[];
  readonly worldImports: string[];
}

/** A controller that records what the App hands it: display settings, backend slash lines, imports. */
function recordingController(): Recording {
  const synced: TuiDisplayPreferences[] = [];
  const dispatched: string[] = [];
  const localImports: string[] = [];
  const worldImports: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  return {
    synced,
    dispatched,
    localImports,
    worldImports,
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() { handlers = undefined; },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    dispatchSlash(line: string) {
      dispatched.push(line);
      handlers?.onMessage({ id: `backend-${dispatched.length}`, role: "system", text: `backend ran ${line}` });
    },
    syncDisplayPreferences(prefs) { synced.push(prefs); },
    importLocalAgents: async (verb) => { localImports.push(verb ?? ""); return { text: "local agent scan done" }; },
    importWorld: async (tool) => { worldImports.push(tool ?? ""); return { text: "world import done" }; }
  };
}

interface Dirs {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly omegaHome: string;
  readonly env: NodeJS.ProcessEnv;
}

async function withFreshHome<T>(run: (dirs: Dirs) => Promise<T>): Promise<T> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ot-tui-2-"));
  const workspaceRoot = path.join(root, "ws");
  const omegaHome = path.join(root, "omega-home");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(omegaHome, { recursive: true });
  const env = {
    HOME: path.join(root, "home"),
    OMEGA_HOME: omegaHome,
    OMEGA_BRAIN_DIR: path.join(root, "brain")
  } as NodeJS.ProcessEnv;
  try {
    return await run({ root, workspaceRoot, omegaHome, env });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function mount(controller: ChatTuiController, dirs?: Dirs) {
  return render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={120}
      keymapStore={NO_KEYMAP_FILE}
      detectReusableLogins={() => []}
      {...(dirs !== undefined ? { workspaceRoot: dirs.workspaceRoot, env: dirs.env } : {})}
    />
  );
}

describe("/keymap vim|default in the full-screen terminal turns vim keys on and off", () => {
  it("/keymap vim turns vim keys on (the composer shows INSERT) and saves the choice", async () => {
    await withFreshHome(async (dirs) => {
      const controller = recordingController();
      const { lastFrame, stdin } = mount(controller, dirs);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(false));
      await submitSlashLine(stdin, lastFrame, "/keymap vim");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("vim mode ON"));
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- INSERT --"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(true));
      expect(lastFrame() ?? "").not.toContain("keymap: usage");
    });
  });

  it("/keymap default turns saved vim keys off", async () => {
    await withFreshHome(async (dirs) => {
      writeFileSync(path.join(dirs.omegaHome, "tui-preferences.json"), JSON.stringify({ vim: true }));
      const controller = recordingController();
      const { lastFrame, stdin } = mount(controller, dirs);
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(true));
      // Vim keys start in INSERT, where typing and Enter behave as usual; no Esc is needed here.
      stdin.write("/keymap default");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/keymap default"));
      await new Promise((resolve) => setTimeout(resolve, 600));
      stdin.write("\r");
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(false));
      expect(lastFrame() ?? "").toContain("vim mode off");
    });
  });

  it("control: /keymap list still shows the rebinding table", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/keymap list");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("keymap (rebind: /keymap set <action> <key>"));
    expect(controller.synced.at(-1)?.vim).toBe(false);
  });
});

describe("/config raw=on|off runs the native /raw handler", () => {
  it("/config raw=on turns raw mode on, /config raw=off turns it off", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/config raw=on");
    await vi.waitFor(() => expect(controller.synced.at(-1)?.raw).toBe(true));
    expect(lastFrame() ?? "").toContain("raw mode ON");
    expect(lastFrame() ?? "").not.toContain("raw is this screen's display setting");
    await submitSlashLine(stdin, lastFrame, "/settings raw=off");
    await vi.waitFor(() => expect(controller.synced.at(-1)?.raw).toBe(false));
    expect(lastFrame() ?? "").toContain("raw mode off");
    expect(controller.dispatched).toEqual([]);
  });

  it("control: /raw on still works, and a word that is not on/off changes nothing", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/config raw=maybe");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Nothing was changed"));
    expect(controller.synced.at(-1)?.raw).toBe(false);
    await submitSlashLine(stdin, lastFrame, "/raw on");
    await vi.waitFor(() => expect(controller.synced.at(-1)?.raw).toBe(true));
  });
});

describe("/clear context|screen in the full-screen terminal", () => {
  it("/clear context starts a fresh conversation through the backend /new", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/clear context");
    await vi.waitFor(() => expect(controller.dispatched).toEqual(["/new"]));
    expect(lastFrame() ?? "").not.toContain("usage: /clear");
  });

  it("/clear screen clears only the view: nothing reaches the backend", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/clear screen");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("The screen is empty again."));
    expect(controller.dispatched).toEqual([]);
  });

  it("control: a bare /clear is still the view-only clear, and an unknown word changes nothing", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/clear everything");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/clear doesn't understand \"everything\""));
    await submitSlashLine(stdin, lastFrame, "/clear");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("The screen is empty again."));
    expect(controller.dispatched).toEqual([]);
  });
});

describe("/import <path> and /import status reach the backend /import", () => {
  it("a path and 'status' are sent to the backend as typed", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/import README.md");
    await vi.waitFor(() => expect(controller.dispatched).toEqual(["/import README.md"]));
    await submitSlashLine(stdin, lastFrame, "/import docs/task.md");
    await vi.waitFor(() => expect(controller.dispatched).toEqual(["/import README.md", "/import docs/task.md"]));
    await submitSlashLine(stdin, lastFrame, "/import status");
    await vi.waitFor(() => expect(controller.dispatched.at(-1)).toBe("/import status"));
    expect(controller.worldImports).toEqual([]);
    expect(controller.localImports).toEqual([]);
  });

  it("control: /import agents is still the local agent scan, and /import hermes the world import", async () => {
    const controller = recordingController();
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/import agents");
    await vi.waitFor(() => expect(controller.localImports).toEqual([""]));
    await submitSlashLine(stdin, lastFrame, "/import hermes");
    await vi.waitFor(() => expect(controller.worldImports).toEqual(["hermes"]));
    expect(controller.dispatched).toEqual([]);
  });
});

describe("terminalPreferences in the chat config seed the full-screen composer", () => {
  it("terminalPreferences.vimMode: true starts the composer with vim keys", async () => {
    await withFreshHome(async (dirs) => {
      writeFileSync(path.join(dirs.omegaHome, "config.json"), JSON.stringify({ terminalPreferences: { vimMode: true } }));
      const controller = recordingController();
      const { lastFrame } = mount(controller, dirs);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- INSERT --"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(true));
    });
  });

  it("terminalPreferences.keymap: vim (no vimMode) starts it with vim keys too", async () => {
    await withFreshHome(async (dirs) => {
      writeFileSync(path.join(dirs.omegaHome, "config.json"), JSON.stringify({ terminalPreferences: { keymap: "vim" } }));
      const controller = recordingController();
      mount(controller, dirs);
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(true));
    });
  });

  it("a /vim choice saved in tui-preferences.json wins over the config", async () => {
    await withFreshHome(async (dirs) => {
      writeFileSync(path.join(dirs.omegaHome, "config.json"), JSON.stringify({ terminalPreferences: { vimMode: true } }));
      writeFileSync(path.join(dirs.omegaHome, "tui-preferences.json"), JSON.stringify({ vim: false }));
      const controller = recordingController();
      const { lastFrame } = mount(controller, dirs);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(false));
      expect(lastFrame() ?? "").not.toContain("-- INSERT --");
    });
  });

  it("control: no config and no saved choice starts without vim keys", async () => {
    await withFreshHome(async (dirs) => {
      const controller = recordingController();
      const { lastFrame } = mount(controller, dirs);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await vi.waitFor(() => expect(controller.synced.at(-1)?.vim).toBe(false));
    });
  });
});

describe("--demo says it is a scripted demo with no model", () => {
  interface Frames {
    readonly statuses: Partial<TuiStatus>[];
    readonly models: (readonly TuiModelOption[])[];
  }
  function recordFrames(controller: ChatTuiController): Frames {
    const statuses: Partial<TuiStatus>[] = [];
    const models: (readonly TuiModelOption[])[] = [];
    const handlers = {
      onStatus: (status: Partial<TuiStatus>) => { statuses.push(status); },
      onModelOptions: (options: readonly TuiModelOption[]) => { models.push(options); },
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onThinking: () => {},
      onExit: () => {}
    } as unknown as TuiEventHandlers;
    controller.start(handlers);
    return { statuses, models };
  }

  it("labels itself on the status line, prices nothing, and lists its models as demo rows that are not connected", () => {
    const controller = createDemoTuiController({ schedule: (fn) => { fn(); } });
    const frames = recordFrames(controller);
    expect(frames.statuses[0]?.statusLabel).toBe("demo — scripted, no model");
    const models = frames.models.at(-1) ?? [];
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model.configured, model.vendor).toBe(false);
      expect(model.label, model.vendor).toMatch(/\(demo\)$/);
    }
    controller.submit("hello");
    const settled = frames.statuses.filter((status) => status.settledTurn === true);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.costPriced).toBe(false);
    expect(settled[0]).not.toHaveProperty("costUsd");
    expect(settled[0]?.statusLabel).toBe("demo — scripted, no model");
  });

  it("the society demo turn prices nothing either", () => {
    const controller = createDemoTuiController({ schedule: (fn) => { fn(); } });
    const frames = recordFrames(controller);
    controller.setSocietyMode?.(true);
    controller.submit("plan it");
    const settled = frames.statuses.filter((status) => status.settledTurn === true);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.costPriced).toBe(false);
    expect(settled[0]).not.toHaveProperty("costUsd");
  });

  it("the full-screen App shows the demo label on screen", async () => {
    const controller = createDemoTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("demo — scripted, no model"));
  });

  it("the demo refuses the integrated Anthropic Console entry rather than pretending to open it", async () => {
    const controller = createDemoTuiController();
    await expect(controller.openAnthropicConsole!()).rejects.toThrow("the demo signs nothing in");
  });

  it("a demo model cannot be switched to as if it were connected", async () => {
    const controller = createDemoTuiController({ schedule: (fn) => { fn(); } });
    recordFrames(controller);
    const result = await controller.switchModel!("anthropic");
    expect(result.ok).toBe(false);
  });

  it("control: the render-test mock (not --demo) keeps its ready status and its one connected row", () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const frames = recordFrames(controller);
    expect(frames.statuses[0]?.statusLabel).toBe("ready");
    expect((frames.models.at(-1) ?? []).filter((model) => model.configured).map((model) => model.vendor)).toEqual(["anthropic"]);
  });
});

describe("the auth menu offers only sign-in methods that are proven", () => {
  /** `/login` → "Sign in with ChatGPT, Claude or another account" → the plan with this name. */
  async function choosePlan(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, name: string): Promise<void> {
    await submitSlashLine(stdin, lastFrame, "/login");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Connect a model"));
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Which account do you have?"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    stdin.write(name);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`❯ ${name}`));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`Search: ${name}`));
    stdin.write("\r");
  }

  /** A chat where Claude Code and OpenAI are signed in. */
  const connectedController = (): ReturnType<typeof recordingController> => {
    const base = recordingController();
    const start = base.start.bind(base);
    return Object.assign(base, {
      start: (h: Parameters<ChatTuiController["start"]>[0]) => {
        const started = start(h);
        h.onModelOptions([
          { vendor: "claude-code", label: "Claude Code (Claude subscription)", defaultModel: "claude-opus-4-8", configured: true, via: "local", credential: "local-cli" },
          { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "connect" },
        ]);
        return started;
      },
    });
  };

  it("offers a plan, a key, a service of one's own and the gateway, and the Anthropic Console among the plans", async () => {
    const { lastFrame, stdin } = mount(recordingController());
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/login");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Connect a model"));
    const frame = lastFrame() ?? "";
    for (const { label } of connectMethods()) expect(frame).toContain(label);
    expect(frame).not.toMatch(/experimental|found on this computer/i);
    expect(connectMethods().map((entry) => entry.method)).toEqual(["oauth", "apikey", "own-address", "gateway"]);
    expect(PLAN_METHODS.map((entry) => entry.method)).toContain("browser-anthropic");
    expect(PLAN_METHODS.map((entry) => entry.method)).not.toContain("browser-openai");
  });

  it("recovers a [TUI-STARTUP-001] session via retryStart (not switchModel) after /login -> Claude Code or OAuth", async () => {
    const retried: string[] = [];
    const switched: string[] = [];
    const base = connectedController();
    const controller: ChatTuiController = {
      ...base,
      hasStartupFailure: () => true,
      retryStart: async (vendor, model) => {
        retried.push(`${vendor}/${model}`);
        return { ok: true };
      },
      switchModel: async (vendor) => {
        switched.push(vendor);
        return { ok: false, reason: "this session never started" };
      },
      loginClaudeCode: async () => ({ ok: true, vendor: "claude-code" }),
      loginOAuth: async (vendor) => ({ ok: true, vendor })
    };
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await choosePlan(stdin, lastFrame, "Claude Pro / Max, through Claude Code");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Claude Code (Claude subscription) is connected. Choose a model:"));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(retried).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(retried).toEqual(["claude-code/claude-opus-4-8"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ model → claude-opus-4-8"));
    expect(switched).toEqual([]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/What should we do\?|First connect a model/u));

    // The same for a plan with a browser sign-in.
    await choosePlan(stdin, lastFrame, "ChatGPT (OpenAI)");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is connected. Choose a model:"));
    await new Promise((resolve) => setTimeout(resolve, 900));
    stdin.write("\r");
    await vi.waitFor(() => expect(retried).toHaveLength(2));
    expect(retried[1]).toBe("openai/gpt-5.5");
    expect(switched).toEqual([]);
  });

  it("handles retryStart returning { ok: false } and rejecting without unhandled rejections", async () => {
    const base = connectedController();
    let attempt = 0;
    const controller: ChatTuiController = {
      ...base,
      hasStartupFailure: () => true,
      retryStart: async () => {
        attempt += 1;
        if (attempt === 1) return { ok: false, reason: "startup still blocked" };
        throw new Error("unexpected boot crash");
      },
      loginClaudeCode: async () => ({ ok: true, vendor: "claude-code" })
    };
    const { lastFrame, stdin } = mount(controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    // First attempt: retryStart resolves with { ok: false, reason }.
    await choosePlan(stdin, lastFrame, "Claude Pro / Max, through Claude Code");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Claude Code (Claude subscription) is connected. Choose a model:"));
    await new Promise((resolve) => setTimeout(resolve, 900));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("startup still blocked"));

    // Second attempt: retryStart rejects -> caught cleanly with sanitized startup error.
    // The list stands open for another choice.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Claude Code (Claude subscription) is connected. Choose a model:"));
    await new Promise((resolve) => setTimeout(resolve, 900));
    stdin.write("\r");
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toMatch(/Provider setup couldn't complete\./u));
    expect(lastFrame() ?? "").not.toContain("unexpected boot crash");
  });
});
