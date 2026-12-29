import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpServer, createOmegaAcpBackend } from "../../../packages/agent-server/src/acp-server.js";
import { AcpClient } from "./acpClient.js";
import { activateWithApi } from "./extension.js";
import type { VsCodeApi, VsCodeUri, VsCodeWebviewView } from "./vscode-types.js";

interface Element {
  readonly textContent: string;
  readonly className: string;
  value: string;
  click(): void;
  dispatchEvent(event: unknown): boolean;
  querySelectorAll(selector: string): Iterable<Element>;
}
interface Page {
  readonly window: {
    readonly document: {
      getElementById(id: string): Element;
      querySelectorAll(selector: string): Iterable<Element>;
    };
    readonly Event: new (type: string) => unknown;
    readonly MessageEvent: new (type: string, init: { data: unknown }) => unknown;
    dispatchEvent(event: unknown): boolean;
    close(): void;
  };
}
const { JSDOM } = createRequire(__filename)("jsdom") as {
  JSDOM: new (html: string, options: object) => Page;
};

interface Step {
  readonly name: string;
  readonly input: Record<string, string>;
}

const uri = (raw: string): VsCodeUri => ({
  scheme: raw.startsWith("omega-diff:") ? "omega-diff" : "file",
  path: raw,
  fsPath: raw,
  toString: () => raw,
});

/** The sidebar as a person sees it: its own page and script, the extension behind it, and the real server with its real tools. */
function sidebar(root: string, firstSteps: readonly Step[], requestTimeoutMs?: number) {
  let steps = firstSteps;
  let step = 0;
  const provider = {
    id: "acp-fixture-model",
    supports: ["text" as const],
    async generate() {
      const next = steps[step];
      step += 1;
      return next === undefined
        ? { content: "Done." }
        : {
            content: "",
            toolCalls: [{ id: `call-${step}`, name: next.name, arguments: next.input }],
          };
    },
  };
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const server = new AcpServer({
    input: toServer,
    output: toClient,
    backend: createOmegaAcpBackend({ provider, env: { HOME: root } }),
  });
  server.start();
  const client = new AcpClient({
    streams: { input: toClient, output: toServer },
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
  });
  const writeFile = vi.fn(async () => undefined);
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const executeCommand = vi.fn(async () => undefined);
  const showInformationMessage = vi.fn(async (): Promise<string | undefined> => undefined);
  const vscode = {
    Uri: { file: uri, parse: uri },
    EventEmitter: class {
      event = () => ({ dispose: () => undefined });
      fire() {}
      dispose() {}
    },
    workspace: {
      workspaceFolders: [{ uri: uri(root), name: "demo" }],
      fs: { writeFile, readFile: async () => new Uint8Array() },
      getConfiguration: () => ({
        get: (_key: string, value?: unknown) => value,
        inspect: () => undefined,
      }),
      registerTextDocumentContentProvider: () => ({ dispose: () => undefined }),
    },
    window: {
      registerWebviewViewProvider: () => ({ dispose: () => undefined }),
      showInformationMessage,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
    },
    commands: {
      registerCommand: (name: string, run: (...args: unknown[]) => unknown) => {
        commands.set(name, run);
        return { dispose: () => undefined };
      },
      executeCommand,
    },
  } as unknown as VsCodeApi;
  const { chatProvider, diffProvider } = activateWithApi(
    vscode,
    { extensionPath: "/ext", subscriptions: [] },
    { acpClient: client, ideBridge: false },
  );
  const pages: Page[] = [];
  const open = (visible = true): Page => {
    let page: Page | undefined;
    let toExtension: (message: unknown) => void = () => undefined;
    const waiting: unknown[] = [];
    const deliver = (data: unknown): void => {
      page?.window.dispatchEvent(new page.window.MessageEvent("message", { data }));
    };
    const view: VsCodeWebviewView = {
      visible,
      webview: {
        options: {},
        html: "",
        postMessage: async (message) => {
          // What crosses to the page is a copy, as in the editor.
          const data: unknown = structuredClone(message);
          if (page === undefined) waiting.push(data);
          else deliver(data);
          return true;
        },
        onDidReceiveMessage: (listener) => {
          toExtension = listener;
          return { dispose: () => undefined };
        },
      },
    };
    chatProvider.resolveWebviewView(view);
    page = new JSDOM(view.webview.html, {
      runScripts: "dangerously",
      beforeParse(window: Record<string, unknown>) {
        window["acquireVsCodeApi"] = () => ({
          postMessage: (message: unknown) => toExtension(structuredClone(message)),
        });
      },
    });
    for (const data of waiting) deliver(data);
    pages.push(page);
    return page;
  };
  const page = open();
  const find = (text: string, at = pages.at(-1)!): Element | undefined =>
    [...at.window.document.querySelectorAll("button")].find((button) =>
      button.textContent.startsWith(text),
    );
  const shown = (at = pages.at(-1)!): string =>
    [...at.window.document.querySelectorAll("#messages > div")]
      .map((box) => box.textContent)
      .join("\n");
  return {
    page,
    client,
    commands,
    /** What the model does in the next turn. */
    again: (next: readonly Step[]) => {
      steps = next;
      step = 0;
    },
    diffProvider,
    executeCommand,
    showInformationMessage,
    writeFile,
    open,
    shown,
    find,
    send: (text: string) => {
      page.window.document.getElementById("input").value = text;
      find("Send", page)?.click();
    },
    click: async (text: string) => {
      await vi.waitFor(() => expect(find(text), shown()).toBeDefined());
      find(text)?.click();
    },
    close: async () => {
      for (const one of pages) one.window.close();
      await client.dispose();
      server.close();
    },
  };
}

describe("the agent of the sidebar works on the files of the workspace", () => {
  let root: string;
  let chat: ReturnType<typeof sidebar> | undefined;
  const file = (): string => path.join(root, "src", "app.ts");
  const old = "const a = 1;\nexport const greeting = 'hello';\nconst z = 26;\n";
  const edited = old.replace("hello", "hello omega");
  const edit: Step = {
    name: "edit_file",
    input: { path: "src/app.ts", oldString: "'hello'", newString: "'hello omega'" },
  };
  const start = (
    ...args: Parameters<typeof sidebar> extends [string, ...infer Rest] ? Rest : never
  ) => {
    chat = sidebar(root, ...args);
    return chat;
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-vscode-agent-")));
    mkdirSync(path.join(root, "src"));
    writeFileSync(file(), old);
  });

  afterEach(async () => {
    await chat?.close();
    chat = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("shows an edit with its changed lines, and the agent writes it after the yes", async () => {
    const chat = start([edit]);
    chat.send("Greet omega");
    await vi.waitFor(() => expect(chat.shown()).toContain("Omega asks: Edit src/app.ts"));
    expect(chat.shown()).toContain(
      "- export const greeting = 'hello';+ export const greeting = 'hello omega';",
    );
    expect(chat.shown()).not.toContain("const z = 26");
    expect(readFileSync(file(), "utf8")).toBe(old);

    await chat.click("Show change: src/app.ts");
    await vi.waitFor(() =>
      expect(chat.executeCommand.mock.calls.map(([name]: unknown[]) => name)).toContain(
        "vscode.diff",
      ),
    );
    await chat.click("Allow once");
    await vi.waitFor(() => expect(chat.shown()).toContain("Done."));
    expect(readFileSync(file(), "utf8")).toBe(edited);
    expect(chat.shown()).toContain("Edit src/app.ts — done");
    expect(chat.shown()).not.toContain("Omega asks");
    // The answer stands below what the agent did, not above it.
    expect(chat.shown().indexOf("Done.")).toBeGreaterThan(chat.shown().indexOf("— done"));

    // The agent has written it: a second writer in the editor would put back what the file held then.
    writeFileSync(file(), "mine\n");
    expect(chat.find("Apply")).toBeUndefined();
    expect(await chat.commands.get("omega.applyDiff")?.()).toMatchObject({ applied: false });
    const { id } = chat.diffProvider.registerDiff({
      filePath: file(),
      oldText: "",
      newText: "x",
      byAgent: true,
    });
    expect(await chat.commands.get("omega.applyDiff")?.(id)).toMatchObject({ applied: false });
    expect(chat.writeFile).not.toHaveBeenCalled();
    expect(readFileSync(file(), "utf8")).toBe("mine\n");
  });

  it("leaves the file as it is after a no, and says so", async () => {
    const chat = start([edit]);
    chat.send("Greet omega");
    await chat.click("Reject");
    await vi.waitFor(() => expect(chat.shown()).toContain("Done."));
    expect(readFileSync(file(), "utf8")).toBe(old);
    expect(chat.shown()).toContain("Edit src/app.ts — failed");
    expect(chat.shown()).toContain("Declined: the person said no");
  });

  it("shows the whole command before it runs, and what it printed after", async () => {
    const command = `printf 'first\\n' && echo ${"long ".repeat(60)}&& echo last > made.txt`;
    const chat = start([{ name: "shell", input: { command } }]);
    chat.send("Run it");
    await vi.waitFor(() => expect(chat.shown()).toContain("Omega asks"));
    expect(chat.shown()).toContain(command);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
    await chat.click("Allow once");
    await vi.waitFor(() => expect(chat.shown()).toContain("Done."));
    expect(existsSync(path.join(root, "made.txt"))).toBe(true);
    expect(chat.shown()).toMatch(/— donefirst\nlong long/u);
  });

  it("waits for the person longer than for any other answer of the server", async () => {
    const chat = start([edit], 100);
    chat.send("Greet omega");
    await vi.waitFor(() => expect(chat.shown()).toContain("Omega asks"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(chat.shown()).not.toContain("timed out");
    await chat.click("Allow once");
    await vi.waitFor(() => expect(chat.shown()).toContain("Done."));
    expect(readFileSync(file(), "utf8")).toBe(edited);
  });

  it("takes the question away when the turn is cancelled", async () => {
    const chat = start([edit]);
    chat.send("Greet omega");
    await vi.waitFor(() => expect(chat.shown()).toContain("Omega asks"));
    await chat.click("Cancel");
    await vi.waitFor(() => expect(chat.shown()).not.toContain("Omega asks"));
    expect(readFileSync(file(), "utf8")).toBe(old);
  });

  it("shows an open question again in a view that was closed, and points to a hidden one", async () => {
    const chat = start([edit, { name: "shell", input: { command: "echo again" } }]);
    chat.send("Greet omega");
    await vi.waitFor(() => expect(chat.shown()).toContain("Omega asks"));
    expect(chat.showInformationMessage).not.toHaveBeenCalled();
    chat.open(false);
    expect(chat.shown()).toContain("Omega asks: Edit src/app.ts");
    await chat.click("Allow once");
    await vi.waitFor(() =>
      expect(chat.showInformationMessage).toHaveBeenCalledWith("Omega asks: echo again", "Show"),
    );
    expect(readFileSync(file(), "utf8")).toBe(edited);
  });

  describe("the mode picker", () => {
    const picker = (chat: ReturnType<typeof sidebar>) =>
      chat.page.window.document.getElementById("mode");
    const pick = (chat: ReturnType<typeof sidebar>, mode: string): void => {
      picker(chat).value = mode;
      picker(chat).dispatchEvent(new chat.page.window.Event("change"));
    };

    it("lets Auto-edit write without a question, and Ask write nothing", async () => {
      const chat = start([
        edit,
        { name: "file_write", input: { path: "never.txt", content: "x" } },
      ]);
      pick(chat, "auto-edit");
      await vi.waitFor(() => expect(chat.client.currentModeId).toBe("auto-edit"));
      chat.send("Greet omega");
      await vi.waitFor(() => expect(readFileSync(file(), "utf8")).toBe(edited));
      expect(chat.shown()).not.toContain("Omega asks");
      await vi.waitFor(() => expect(chat.shown()).toContain("Done."));

      pick(chat, "read-only");
      await vi.waitFor(() => expect(chat.client.currentModeId).toBe("read-only"));
      rmSync(path.join(root, "never.txt"));
      chat.again([{ name: "file_write", input: { path: "never.txt", content: "x" } }]);
      chat.send("Write it");
      await vi.waitFor(() => expect(chat.shown()).toContain("failed"));
      expect(existsSync(path.join(root, "never.txt"))).toBe(false);
      // The call of this turn has the id of the first one, and a card of its own.
      expect(chat.shown()).toContain("Edit src/app.ts — done");
      expect(chat.shown()).not.toContain("Omega asks");
    });

    it("shows the mode the server keeps to, after a new session and after an error", async () => {
      const chat = start([]);
      pick(chat, "full-access");
      await vi.waitFor(() => expect(chat.client.currentModeId).toBe("full-access"));
      await chat.commands.get("omega.newSession")?.();
      expect(chat.client.currentModeId).toBe("default");
      expect(picker(chat).value).toBe("default");

      vi.spyOn(chat.client, "setMode").mockRejectedValueOnce(new Error("no"));
      pick(chat, "full-access");
      await vi.waitFor(() => expect(chat.shown()).toContain("Error: no"));
      expect(picker(chat).value).toBe("default");
    });
  });
});
