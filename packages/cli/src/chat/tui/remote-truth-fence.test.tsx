import { messageBoxText } from "./message-box.test-helper.js";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const STATUS: TuiStatus = {
  model: "workspace",
  providerId: "workspace",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "remote workspace ready",
  branch: "local-only-branch"
};

async function submitSlashLine(
  stdin: { write: (value: string) => void },
  lastFrame: () => string | undefined,
  line: string,
  waitForComposer = true
): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(line));
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen — a remote session's catalog does not list backend commands — nothing owns
  // the key, and an idle Esc clears the draft like any other, so it is only pressed when a panel is up.
  await new Promise((resolve) => setTimeout(resolve, 60)); // the panel paints a frame after the text
  if (/(?:· esc(?: dismiss)?|Esc back)[\s─…╯│]*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27));
  }
  const token = line.split(/\s+/, 1)[0]!;
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(!/esc dismiss|Enter chooses|Enter sends/iu.test(frame) || frame.includes(`There is no ${token}`)).toBe(true);
  });
  // ESC-then-CR inside COMPOSER_ALT_ENTER_MS is ⌥⏎ (a newline) to the product, because that is how a
  // live PTY delivers Option+Enter. Back-to-back writes therefore typed a newline and the line stayed
  // in the composer — which is why the idle placeholder never came back. Let the window lapse first.
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
  if (waitForComposer) {
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  }
}

function remoteController(options: { readonly dispatch?: boolean; readonly localConnectors?: ChatTuiController["listConnectors"] } = {}) {
  let handlers: TuiEventHandlers | undefined;
  let messageId = 0;
  const submit = vi.fn();
  const dispatchSlash = vi.fn((line: string) => {
    messageId += 1;
    handlers?.onMessage({ id: `remote-command-${messageId}`, role: "system", text: `remote handled ${line}` });
  });
  const addMcpServer = vi.fn(() => ({ ok: true as const }));
  const controller: ChatTuiController = {
    controllerIdentity: { kind: "remote", origin: "https://managed.omega.test" },
    start(next) {
      handlers = next;
      next.onStatus({ busy: false, statusLabel: "remote workspace ready" });
    },
    stop() {
      handlers = undefined;
    },
    submit,
    interrupt() {},
    resolveApproval() {},
    addMcpServer,
    ...(options.localConnectors !== undefined ? { listConnectors: options.localConnectors } : {}),
    ...(options.dispatch === false ? {} : { dispatchSlash })
  };
  return { controller, submit, dispatchSlash, addMcpServer };
}

describe("ChatApp remote truth fence", () => {
  it("routes backend and local-capability slashes only to the remote controller", async () => {
    const listConnectors = vi.fn(() => [{
      id: "local-only",
      label: "Local Only",
      category: "dev" as const,
      summary: "must not be read",
      auth: "none" as const,
      server: { command: "local-only" },
      publisher: "vendor" as const,
      connected: false
    }]);
    const remote = remoteController({ localConnectors: listConnectors });
    const dispatchBackend = vi.fn(async () => "fresh local backend output");
    const { stdin, lastFrame } = render(
      <ChatApp
        controller={remote.controller}
        initialStatus={STATUS}
        columns={110}
        dispatchBackend={dispatchBackend}
      />
    );

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("On the server https://managed.omega.test"));
    expect(lastFrame() ?? "").not.toContain("local-only-branch");
    expect(lastFrame() ?? "").not.toContain("! npm test");
    expect(lastFrame() ?? "").not.toContain("@ files");
    const commands = [
      "/connect",
      "/channels",
      "/mcp add demo npx -y package",
      "/connectors tools github hosted/v2",
      "/status"
    ];
    for (const command of commands) {
      await submitSlashLine(stdin, lastFrame, command);
      await vi.waitFor(() => expect(remote.dispatchSlash).toHaveBeenCalledTimes(commands.indexOf(command) + 1));
    }

    expect(remote.dispatchSlash.mock.calls.map(([line]) => line)).toEqual(commands);
    expect(remote.submit).not.toHaveBeenCalled();
    expect(remote.addMcpServer).not.toHaveBeenCalled();
    expect(listConnectors).not.toHaveBeenCalled();
    expect(dispatchBackend).not.toHaveBeenCalled();
  });

  it("runs a server command typed in full while the open menu shows a longer name", async () => {
    const remote = remoteController();
    const { stdin, lastFrame } = render(
      <ChatApp controller={remote.controller} initialStatus={STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("On the server https://managed.omega.test"));

    stdin.write("/connect");
    // The menu shows `/connectors`, the only listed name that starts like this, and does not mark it. No Esc: Enter meets the menu.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("  /connectors"), { timeout: 20_000 });
    expect(lastFrame() ?? "").not.toContain("❯ /connectors");
    stdin.write("\r");
    await vi.waitFor(() => expect(remote.dispatchSlash).toHaveBeenCalled());
    expect(remote.dispatchSlash.mock.calls.map(([line]) => line)).toEqual(["/connect"]);

    // An unfinished name still runs the row that the menu shows.
    stdin.write("/connecto");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ /connectors"));
    stdin.write("\r");
    await vi.waitFor(() => expect(remote.dispatchSlash).toHaveBeenCalledTimes(2));
    expect(remote.dispatchSlash).toHaveBeenLastCalledWith("/connectors");
  }, 60_000);

  it("a name typed in full goes to the server with the menu open, never the listed command it begins", async () => {
    const remote = remoteController();
    const { stdin, lastFrame } = render(
      <ChatApp controller={remote.controller} initialStatus={STATUS} columns={110} />
    );
    const frame = (): string => lastFrame() ?? "";
    await vi.waitFor(() => expect(frame()).toContain("On the server https://managed.omega.test"));
    const sent = (): readonly string[] => remote.dispatchSlash.mock.calls.map(([line]) => line);
    // Half a name shows that the lists are here: Enter runs the listed command it begins.
    stdin.write("/connecto");
    await vi.waitFor(() => expect(frame()).toContain("❯ /connectors"), { timeout: 20_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(sent()).toEqual(["/connectors"]));
    for (const name of ["/connect", "/cd", "/start", "/state", "/init"]) {
      stdin.write(name);
      await vi.waitFor(() => expect(frame()).toContain("Enter sends · Esc back"));
      expect(frame()).not.toMatch(/^ *│ ❯ \/\S+ {2,}[^\s│]/mu);
      stdin.write("\r");
      await vi.waitFor(() => expect(sent().at(-1)).toBe(name));
    }
    stdin.write("/connect\r"); // and in one read, before any menu is drawn
    await vi.waitFor(() => expect(sent()).toEqual(["/connectors", "/connect", "/cd", "/start", "/state", "/init", "/connect"]));

    // The arrows and Tab still choose the listed one.
    stdin.write("/connect");
    await vi.waitFor(() => expect(frame()).toContain("  /connectors"));
    stdin.write("\t");
    await vi.waitFor(() => expect(frame()).toMatch(/^ *\/connectors/mu));
    expect(sent()).toHaveLength(7);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent().at(-1)).toBe("/connectors"));
  }, 60_000);

  it("refuses the fresh local backend fallback when remote slash dispatch is absent", async () => {
    const remote = remoteController({ dispatch: false });
    const dispatchBackend = vi.fn(async () => "fresh local backend output");
    const { stdin, lastFrame } = render(
      <ChatApp
        controller={remote.controller}
        initialStatus={STATUS}
        columns={110}
        dispatchBackend={dispatchBackend}
      />
    );

    await submitSlashLine(stdin, lastFrame, "/channels");
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/\s+/g, " ")).toContain("no local backend state was used"));

    expect(dispatchBackend).not.toHaveBeenCalled();
    expect(remote.submit).not.toHaveBeenCalled();
  });

  it("replaces local connector onboarding with the managed remote notice", async () => {
    const listConnectors = vi.fn(() => [{
      id: "local-secret-connector",
      label: "Local Secret Connector",
      category: "dev" as const,
      summary: "must stay hidden",
      auth: "none" as const,
      server: { command: "local-secret" },
      publisher: "vendor" as const,
      connected: true
    }]);
    const remote = remoteController({ localConnectors: listConnectors });
    const { lastFrame } = render(
      <ChatApp controller={remote.controller} initialStatus={STATUS} onboarding columns={100} />
    );

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("remote workspace"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("origin: https://managed.omega.test");
    expect(frame.replace(/\s+/gu, " ")).toContain("Local setup is disabled");
    expect(frame.replace(/\s+/gu, " ")).toContain("/connectors tools <id>");
    expect(frame).not.toContain("Local Secret Connector");
    expect(listConnectors).not.toHaveBeenCalled();
  });

  it("attaches a remote session without invoking local resume or backend fallback paths", async () => {
    const sessionId = "remote-session-42";
    const attachSession = vi.fn(async (_id: string): Promise<void> => {});
    const loadSessionTranscript = vi.fn(async (_id: string): Promise<readonly TuiMessage[]> => []);
    const dispatchBackend = vi.fn(async (line: string) => `local fallback ${line}`);
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      controllerIdentity: { kind: "remote", origin: "https://managed.omega.test" },
      start(next) {
        handlers = next;
        next.onStatus({ busy: false, statusLabel: "remote workspace ready" });
        next.onMessage({ id: "old-message", role: "assistant", text: "old remote transcript" });
      },
      stop() {
        handlers = undefined;
      },
      submit() {},
      interrupt() {},
      resolveApproval() {},
      listSessions: async () => [{
        id: sessionId,
        turns: 3,
        createdAt: "2026-07-10T12:00:00.000Z",
        current: false,
        title: "Remote release session"
      }],
      loadSessionTranscript,
      attachSession
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} dispatchBackend={dispatchBackend} />
    );

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("old remote transcript"));
    await submitSlashLine(stdin, lastFrame, "/sessions", false);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Remote release session"));
    stdin.write("\r");

    await vi.waitFor(() => expect(attachSession).toHaveBeenCalledWith(sessionId));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("attached remote session remote-s"));
    expect(loadSessionTranscript).not.toHaveBeenCalled();
    expect(dispatchBackend).not.toHaveBeenCalled();
    expect(handlers).toBeDefined();
  });
});
