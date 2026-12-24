import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { LACKS_KEY } from "./form-command.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { pasteMarkers } from "./paste-markers.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

vi.hoisted(() => {
  for (const name of ["TMUX", "STY", "ZELLIJ"]) delete process.env[name];
  process.env["TERM"] = "xterm-256color";
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const KEY = ["sk", "fake", "745ddb889cd777e9"].join("-");
const UP = "\x1b[A";
const STATUS = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

const { render, cleanup } = createTrackedInkRenderer();
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "omega-line-without-key-"));
  pasteMarkers.forget();
  pasteMarkers.request(); // the test output is no terminal, so the App does not ask
  pasteMarkers.read("\x1b[>0;276;0c"); // the terminal's name
});
afterEach(() => {
  cleanup();
  rmSync(folder, { recursive: true, force: true });
});

/** A chat in the same folder as the one before it, and what it ran. */
async function chat() {
  const ran: string[] = [];
  const note =
    (name: string) =>
    (...args: readonly unknown[]): void => {
      ran.push(`${name} ${JSON.stringify(args)}`);
    };
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  const controller: ChatTuiController = Object.assign(Object.create(base) as ChatTuiController, {
    submit: (text: string) => {
      ran.push(text);
    },
    runShell: note("shell"),
    dispatchSlash: note("command"),
    addMcpServer: note("mcp add"),
    loginApiKey: note("login"),
  });
  const { stdin, lastFrame, unmount } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={150}
      workspaceRoot={folder}
      env={{ OMEGA_HOME: join(folder, "omega-home") } as NodeJS.ProcessEnv}
    />,
  );
  const screen = (): string => (lastFrame() ?? "").replace(/[\s│]+/gu, " ");
  const shows = (text: string): Promise<void> =>
    vi.waitFor(() => expect(screen()).toContain(text), 3_000);
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      stdin.write(key);
      await pause(120);
    }
  };
  await shows("type a task");
  return { ran, screen, shows, press, unmount, write: stdin.write.bind(stdin) };
}

/** Typed in one chat and cleared there, then recalled in the next one. */
async function recalledLater(line: string) {
  const before = await chat();
  await before.press(line, "\x03");
  before.unmount();
  const file = readFileSync(join(folder, "omega-home", "chat-input-history.jsonl"), "utf8");
  expect(file).not.toContain(KEY.slice(8));
  const later = await chat();
  await later.press(UP);
  return later;
}

describe("a line of an earlier chat that had a key in it", () => {
  it.each([
    ["a message", `my key ${KEY} is new`, "my key [key left out] is new"],
    ["a shell line", `! echo ${KEY}`, "! echo [key left out]"],
    [
      "a new MCP server",
      `/mcp add demo --env DEMO_TOKEN=${KEY} npx demo`,
      "/mcp add demo --env DEMO_TOKEN=[key left out] npx demo",
    ],
    [
      "a new MCP server with a header",
      `/mcp add demo https://example.com/mcp --header "Authorization: Bearer ${KEY}"`,
      '/mcp add demo https://example.com/mcp --header "Authorization: Bearer [key left out]"',
    ],
    [
      "a shell line with a header",
      `! curl -H "Authorization: Bearer ${KEY}" https://example.com`,
      '! curl -H "Authorization: Bearer [key left out]" https://example.com',
    ],
    ["a connector", `/connect github ${KEY}`, "/connect github [key left out]"],
    ["an option", `/login openai --api-key ${KEY}`, "/login openai --api-key [key left out]"],
  ])("%s does not run, and stays in the box", async (_name, line, shown) => {
    const view = await recalledLater(line);
    await view.shows(shown);
    await view.press("\r");
    await view.shows(LACKS_KEY);
    expect(view.screen().split(shown)).toHaveLength(2);
    await view.press("\r");
    expect(view.ran).toEqual([]);
  });

  it("takes the key where the mark was, right after it was not sent", async () => {
    const line = `/connect github ${KEY}`;
    const view = await recalledLater(line);
    view.write("\r");
    await view.shows(LACKS_KEY);
    view.write("\x7f".repeat("[key left out]".length));
    view.write(KEY);
    await view.shows(`› ${line}`);
    await view.press("\r");
    await vi.waitFor(() => expect(view.ran).toEqual([expect.stringContaining(line)]));
  });

  it("runs once the key is there again", async () => {
    const view = await recalledLater(`! echo ${KEY}`);
    await view.press("\r");
    await view.shows(LACKS_KEY);
    await view.press("\x17", "\x17", "\x17", "it", "\r");
    await vi.waitFor(() => expect(view.ran).toEqual([expect.stringContaining("echo it")]));
  });

  it("does not say that it ran, and keeps the lines after it", async () => {
    const view = await recalledLater(`! echo ${KEY}`);
    await view.press("\rsecond one\rthird");
    await view.shows("third");
    await view.press("\r");
    await view.shows(LACKS_KEY);
    await view.shows("› ! echo [key left out] second one third");
    expect(view.screen()).not.toContain("Only the first line ran");
    expect(view.ran).toEqual([]);
  });

  it.each([
    [`/login openai ${KEY}`, "log in / add a provider"],
    [`/secret DEMO_TOKEN ${KEY}`, "DEMO_TOKEN"],
    [`/mcp key DEMO_TOKEN ${KEY}`, "DEMO_TOKEN"],
  ])("%s asks for the key", async (line, title) => {
    const view = await recalledLater(line);
    await view.press("\r");
    await view.shows(title);
    expect(view.screen()).not.toContain(LACKS_KEY);
    expect(view.screen()).not.toContain("[key left out]");
    expect(view.ran).toEqual([]);
  });
});

describe("a long word that only looks like a key", () => {
  it("is all there in the chat it was typed in: recalled, and sent", async () => {
    const line = `open ${KEY} now`;
    const view = await chat();
    await view.press(line, "\x03", UP);
    await view.shows(`› ${line}`);
    await view.press("\r");
    await vi.waitFor(() => expect(view.ran).toEqual([line]));
    await view.press(UP);
    await view.shows(`› ${line}`);
  });
});
