import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpServer, type AcpAgentBackend } from "../../../packages/agent-server/src/acp-server.js";
import { AcpClient } from "./acpClient.js";
import { OmegaChatViewProvider, renderChatWebviewHtml } from "./chatViewProvider.js";
import { OMEGA_DIFF_SCHEME, OmegaDiffProvider } from "./diffProvider.js";
import { activateWithApi, resolveAcpLaunchConfig } from "./extension.js";
import type { VsCodeApi, VsCodeExtensionContext, VsCodeUri, VsCodeWebviewView } from "./vscode-types.js";

function makeUri(raw: string): VsCodeUri {
  const isFile = !raw.includes("://") && !raw.startsWith(`${OMEGA_DIFF_SCHEME}:`);
  const fsPath = isFile ? raw : raw.replace(/^file:\/\//, "");
  return {
    scheme: isFile ? "file" : raw.split(":")[0]!,
    path: fsPath,
    fsPath,
    toString: () => (isFile ? `file://${raw}` : raw)
  };
}

function createMockVsCode(workspaceRoot = "/workspace/demo") {
  const writtenFiles = new Map<string, string>();
  const executedCommands: Array<{ command: string; args: unknown[] }> = [];
  const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
  const webviewViews = new Map<string, OmegaChatViewProvider>();

  class MockEmitter<T> {
    private readonly listeners: Array<(e: T) => void> = [];
    event = (listener: (e: T) => void) => {
      this.listeners.push(listener);
      return { dispose: () => undefined };
    };
    fire(data: T): void {
      for (const l of this.listeners) l(data);
    }
    dispose(): void {
      this.listeners.length = 0;
    }
  }

  const vscode: VsCodeApi = {
    Uri: {
      file: (p) => makeUri(p),
      parse: (v) => makeUri(v)
    },
    EventEmitter: MockEmitter,
    workspace: {
      workspaceFolders: [{ uri: makeUri(workspaceRoot), name: "demo" }],
      fs: {
        async writeFile(uri, content) {
          writtenFiles.set(uri.fsPath, Buffer.from(content).toString("utf8"));
        },
        async readFile(uri) {
          return Buffer.from(writtenFiles.get(uri.fsPath) ?? "", "utf8");
        }
      },
      getConfiguration: () => ({
        get: <T,>(_key: string, defaultValue?: T) => defaultValue,
        inspect: () => undefined
      }),
      registerTextDocumentContentProvider: () => ({ dispose: () => undefined })
    },
    window: {
      activeTextEditor: {
        document: {
          uri: makeUri(`${workspaceRoot}/src/app.ts`),
          languageId: "typescript",
          getText: () => "export const greeting = 'hello';\n"
        },
        selection: { isEmpty: true }
      },
      registerWebviewViewProvider: (viewId, provider) => {
        webviewViews.set(viewId, provider as OmegaChatViewProvider);
        return { dispose: () => undefined };
      },
      showInformationMessage: vi.fn(async () => undefined),
      showWarningMessage: vi.fn(async () => undefined),
      showErrorMessage: vi.fn(async () => undefined)
    },
    commands: {
      registerCommand: (cmd, cb) => {
        registeredCommands.set(cmd, cb);
        return { dispose: () => undefined };
      },
      executeCommand: async (command, ...args) => {
        executedCommands.push({ command, args });
        return undefined;
      }
    }
  };

  return { vscode, writtenFiles, executedCommands, registeredCommands, webviewViews };
}

describe("Omega VS Code / Cursor Extension", () => {
  const servers: AcpServer[] = [];
  const clients: AcpClient[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.dispose();
    for (const s of servers.splice(0)) s.close();
  });

  function wireInMemoryAcp(backend?: AcpAgentBackend) {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const server = new AcpServer({ input: clientToServer, output: serverToClient, ...(backend ? { backend } : {}) });
    server.start();
    const client = new AcpClient({ streams: { input: serverToClient, output: clientToServer } });
    servers.push(server);
    clients.push(client);
    return { server, client };
  }

  it("bridges a controlled ACP backend through permission and diff plumbing", async () => {
    const backend: AcpAgentBackend = {
      async runPrompt(ctx) {
        const perm = await ctx.requestPermission({
          toolCallId: "edit-1",
          title: "Edit src/app.ts",
          kind: "edit"
        });
        if (perm.outcome !== "selected" || perm.optionId !== "allow_once") {
          return { stopReason: "refusal" };
        }
        ctx.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-1",
          status: "completed",
          title: "Update greeting",
          content: [
            {
              type: "diff",
              path: "src/app.ts",
              oldText: "export const greeting = 'hello';\n",
              newText: "export const greeting = 'hello omega';\n"
            }
          ]
        });
        ctx.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Updated greeting." }
        });
        return { stopReason: "end_turn" };
      }
    };

    const { client } = wireInMemoryAcp(backend);
    const mock = createMockVsCode("/workspace/demo");
    const context: VsCodeExtensionContext = { extensionPath: "/ext", subscriptions: [] };
    const ext = activateWithApi(mock.vscode, context, { acpClient: client });

    const posted: Array<Record<string, unknown>> = [];
    let onMessage: ((msg: unknown) => void) | undefined;
    const view: VsCodeWebviewView = {
      webview: {
        options: {},
        html: "",
        postMessage: async (m) => {
          const obj = m as Record<string, unknown>;
          posted.push(obj);
          if (obj["type"] === "permissionRequest") {
            const ev = obj["event"] as { requestId: string | number };
            onMessage?.({ type: "permissionDecision", requestId: ev.requestId, optionId: "allow_once" });
          }
          return true;
        },
        onDidReceiveMessage: (listener) => {
          onMessage = listener;
          return { dispose: () => undefined };
        }
      }
    };
    ext.chatProvider.resolveWebviewView(view);
    expect(view.webview.html).toContain("Content-Security-Policy");

    // Attach active file and send prompt
    const attached = mock.registeredCommands.get("omega.attachActiveFile")?.();
    expect(attached).toBeDefined();

    await ext.chatProvider.sendPrompt("Change greeting to hello omega");

    expect(posted.some((m) => m["type"] === "permissionRequest")).toBe(true);
    expect(posted.some((m) => m["type"] === "assistantChunk" && m["text"] === "Updated greeting.")).toBe(true);
    expect(posted.some((m) => m["type"] === "toolCallUpdate" && m["status"] === "completed")).toBe(true);
    const pendingDiffs = ext.diffProvider.listPendingDiffs();
    expect(pendingDiffs).toHaveLength(1);

    // Preview and apply proposed diff
    const diffId = pendingDiffs[0]!.id;
    const previewed = await mock.registeredCommands.get("omega.previewDiff")?.(diffId);
    expect(previewed).toBe(true);
    expect(mock.executedCommands.some((c) => c.command === "vscode.diff")).toBe(true);

    const applied = (await mock.registeredCommands.get("omega.applyDiff")?.(diffId)) as {
      applied: boolean;
      filePath?: string;
    };
    expect(applied.applied).toBe(true);
    expect(mock.writtenFiles.get("/workspace/demo/src/app.ts")).toBe("export const greeting = 'hello omega';\n");
  });

  it("keeps characters whole when the server's bytes arrive one at a time", async () => {
    const fromServer = new PassThrough();
    const toServer = new PassThrough();
    const client = new AcpClient({ streams: { input: fromServer, output: toServer } });
    clients.push(client);
    const send = async (message: Record<string, unknown>) => {
      for (const byte of Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)) {
        fromServer.write(Buffer.from([byte]));
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    toServer.once("data", (line: Buffer) => {
      void send({ id: (JSON.parse(line.toString("utf8")) as { id: number }).id, result: { protocolVersion: 1 } });
    });
    await client.connect();
    const text = "Zürich 咖啡 🏢";
    const updates: unknown[] = [];
    const titles: string[] = [];
    client.on("update", (event: { update: { content: { text: string } } }) => updates.push(event.update.content.text));
    client.on("permissionRequest", (event: { toolCall: { title: string } }) => titles.push(event.toolCall.title));

    await send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    await send({ id: "p1", method: "session/request_permission", params: { sessionId: "s", toolCall: { toolCallId: "t", title: `Edit ${text}` }, options: [] } });

    expect(updates).toEqual([text]);
    expect(titles).toEqual([`Edit ${text}`]);
  });

  it("keeps characters whole in the server's stderr, and starts a new server without the last one's cut character", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-acp-cut-"));
    const script = path.join(dir, "server.mjs");
    // The first start ends inside a character; a second start answers as usual.
    writeFileSync(script, `
      import { existsSync, writeFileSync } from "node:fs";
      const again = existsSync("started");
      writeFileSync("started", "");
      process.stdin.once("data", (line) => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(line).id, result: { protocolVersion: 1 } }) + "\\n");
        if (again) return;
        const bytes = Buffer.from("咖啡 🏢");
        process.stderr.write(bytes.subarray(0, 4));
        setTimeout(() => {
          process.stderr.write(bytes.subarray(4));
          process.stdout.write(bytes.subarray(0, 1), () => process.exit(0));
        }, 200);
      });
    `);
    try {
      const client = new AcpClient({ command: process.execPath, args: [script], cwd: dir, requestTimeoutMs: 10_000 });
      clients.push(client);
      let stderr = "";
      client.on("stderr", (text: string) => { stderr += text; });
      const second = new Promise((resolve, reject) => {
        client.once("exit", () => { client.connect().then(resolve, reject); });
      });
      await client.connect();
      await second;
      expect(client.isConnected).toBe(true);
      expect(stderr).toBe("咖啡 🏢");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A child that outlives its parent and holds its stdout: POSIX only.
  it.skipIf(process.platform === "win32")("starts a new server without what the last one's stdout still brings", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-acp-late-"));
    const script = path.join(dir, "server.mjs");
    // The first server ends at once; its child then writes half a character, before the second server answers.
    writeFileSync(script, `
      import { spawn } from "node:child_process";
      import { existsSync, writeFileSync } from "node:fs";
      const again = existsSync("started");
      writeFileSync("started", "");
      const late = "setTimeout(() => process.stdout.write(Buffer.from([0xe5]), () => require('node:fs').writeFileSync('ended', '')), 300)";
      process.stdin.once("data", (line) => {
        const answer = JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(line).id, result: { protocolVersion: 1 } }) + "\\n";
        if (again) {
          const wait = setInterval(() => {
            if (!existsSync("ended")) return;
            clearInterval(wait);
            setTimeout(() => process.stdout.write(answer), 200);
          }, 20);
          return;
        }
        process.stdout.write(answer, () => {
          spawn(process.execPath, ["-e", late], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
          setTimeout(() => process.exit(0), 50);
        });
      });
    `);
    try {
      const client = new AcpClient({ command: process.execPath, args: [script], cwd: dir, requestTimeoutMs: 10_000 });
      clients.push(client);
      const second = new Promise((resolve, reject) => {
        client.once("exit", () => { client.connect().then(resolve, reject); });
      });
      await client.connect();
      await second;
      expect(client.isConnected).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("lists ACP sessions, filters by workspace, and replays a selected transcript", async () => {
    const { client } = wireInMemoryAcp();
    await client.connect();
    const firstSession = await client.newSession("/workspace/demo", "default");
    await client.prompt([{ type: "text", text: "First question" }]);
    await client.newSession("/workspace/other", "default");

    const mock = createMockVsCode("/workspace/demo");
    const ext = activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: client });
    const posted: Array<Record<string, unknown>> = [];
    const view: VsCodeWebviewView = {
      webview: {
        options: {},
        html: "",
        postMessage: async (message) => {
          posted.push(message as Record<string, unknown>);
          return true;
        },
        onDidReceiveMessage: () => ({ dispose: () => undefined })
      }
    };
    ext.chatProvider.resolveWebviewView(view);

    const sessions = await ext.chatProvider.refreshSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: firstSession, title: "First question", cwd: "/workspace/demo" });
    expect(posted.some((message) => message["type"] === "sessionHistory")).toBe(true);

    posted.length = 0;
    await ext.chatProvider.loadSession(firstSession);
    expect(posted.some((message) => message["type"] === "userChunk" && message["text"] === "First question")).toBe(true);
    expect(
      posted.some(
        (message) =>
          message["type"] === "assistantChunk" &&
          message["text"] === "Omega ACP session (default) received: First question"
      )
    ).toBe(true);
  });

  it("attaches only the selected range with source line metadata", () => {
    const mock = createMockVsCode("/workspace/demo");
    const { client } = wireInMemoryAcp();
    const ext = activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: client });
    const editor = mock.vscode.window.activeTextEditor;
    if (editor === undefined) throw new Error("mock editor missing");
    Object.defineProperty(editor, "selection", {
      value: { isEmpty: false, start: { line: 2 }, end: { line: 4 } },
      configurable: true
    });

    const attached = mock.registeredCommands.get("omega.attachSelection")?.();
    expect(attached).toMatchObject({
      label: "src/app.ts:3-5",
      text: "export const greeting = 'hello';\n",
      startLine: 3,
      endLine: 5
    });
    expect(ext.chatProvider.attachSelection()).toBeDefined();
    expect(renderChatWebviewHtml("nonce")).toContain('type: "attachSelection"');
  });

  it("loads the workspace session after reconnect and starts fresh when it is gone", async () => {
    const { client } = wireInMemoryAcp();
    const mock = createMockVsCode("/workspace/demo");
    const state = new Map<string, unknown>([["omega.acp.session:/workspace/demo", "acp_previous"]]);
    const context: VsCodeExtensionContext = {
      extensionPath: "/ext",
      subscriptions: [],
      workspaceState: {
        get: <T,>(key: string) => state.get(key) as T | undefined,
        update: async (key: string, value: unknown) => {
          if (value === undefined) state.delete(key);
          else state.set(key, value);
        }
      }
    };
    const ext = activateWithApi(mock.vscode, context, { acpClient: client, ideBridge: false });

    await ext.chatProvider.sendPrompt("reconnect me");

    const sessionId = state.get("omega.acp.session:/workspace/demo");
    expect(sessionId).toMatch(/^acp_/);
    expect(sessionId).not.toBe("acp_previous");
    expect(mock.vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "Omega: The previous ACP session was unavailable; started a new session."
    );
  });

  it("forwards ACP plan updates and clears the VS Code plan card", async () => {
    const backend: AcpAgentBackend = {
      async runPrompt(ctx) {
        ctx.emitUpdate({
          sessionUpdate: "plan",
          entries: [{ content: "Inspect the workspace", priority: "high", status: "in_progress" }]
        });
        ctx.emitUpdate({
          sessionUpdate: "plan",
          entries: [
            { content: "Inspect the workspace", priority: "high", status: "completed" },
            { content: "Apply the fix", priority: "medium", status: "pending" }
          ]
        });
        ctx.emitUpdate({ sessionUpdate: "plan", entries: [] });
        return { stopReason: "end_turn" };
      }
    };

    const { client } = wireInMemoryAcp(backend);
    const mock = createMockVsCode("/workspace/demo");
    const ext = activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: client });
    const posted: Array<Record<string, unknown>> = [];
    const view: VsCodeWebviewView = {
      webview: {
        options: {},
        html: "",
        postMessage: async (message) => {
          posted.push(message as Record<string, unknown>);
          return true;
        },
        onDidReceiveMessage: () => ({ dispose: () => undefined })
      }
    };
    ext.chatProvider.resolveWebviewView(view);

    await ext.chatProvider.sendPrompt("Plan and apply the fix");

    const plans = posted.filter((message) => message["type"] === "plan");
    expect(plans).toHaveLength(3);
    expect(plans[0]?.["entries"]).toEqual([
      { content: "Inspect the workspace", priority: "high", status: "in_progress" }
    ]);
    expect(plans[1]?.["entries"]).toEqual([
      { content: "Inspect the workspace", priority: "high", status: "completed" },
      { content: "Apply the fix", priority: "medium", status: "pending" }
    ]);
    expect(plans[2]?.["entries"]).toEqual([]);
    expect(view.webview.html).toContain('msg.type === "plan"');
    expect(view.webview.html).toContain("activePlan?.remove()");
  });

  it("shows the ACP mode picker and switches the active session mode", async () => {
    const { client } = wireInMemoryAcp();
    const mock = createMockVsCode("/workspace/demo");
    const ext = activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: client });
    const posted: Array<Record<string, unknown>> = [];
    let onMessage: ((msg: unknown) => void) | undefined;
    const view: VsCodeWebviewView = {
      webview: {
        options: {},
        html: "",
        postMessage: async (message) => {
          posted.push(message as Record<string, unknown>);
          return true;
        },
        onDidReceiveMessage: (listener) => {
          onMessage = listener;
          return { dispose: () => undefined };
        }
      }
    };

    ext.chatProvider.resolveWebviewView(view);
    expect(view.webview.html).toContain('<select id="mode"');
    expect(view.webview.html).toContain('value="read-only">Ask</option>');
    expect(view.webview.html).toContain('value="full-access">Full access</option>');
    expect(posted).toContainEqual({ type: "modeChanged", modeId: "default" });

    onMessage?.({ type: "setMode", modeId: "auto-edit" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.currentModeId).toBe("auto-edit");
    expect(posted).toContainEqual({ type: "modeChanged", modeId: "auto-edit" });

    onMessage?.({ type: "setMode", modeId: "full-access" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.currentModeId).toBe("full-access");
  });

  it("refuses diff writes escaping the workspace root and supports rejectDiff", async () => {
    const mock = createMockVsCode("/workspace/demo");
    const provider = new OmegaDiffProvider(mock.vscode, "/workspace/demo");

    const escaped = provider.registerDiff({
      filePath: "/etc/passwd",
      oldText: "",
      newText: "nope"
    });
    const refused = await provider.applyDiff(escaped.id);
    expect(refused.applied).toBe(false);
    expect(refused.error).toMatch(/outside workspace root/);

    expect(provider.rejectDiff(escaped.id)).toBe(true);
    expect(provider.listPendingDiffs()).toHaveLength(0);
    provider.dispose();
  });

  it("DX-05: refuses diff writes escaping workspaceRoot via directory or dangling file symlinks", async () => {
    const wsDir = mkdtempSync(path.join(tmpdir(), "omega-vscode-ws-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "omega-vscode-outside-"));
    try {
      writeFileSync(path.join(outsideDir, "secret.txt"), "original", "utf8");
      symlinkSync(outsideDir, path.join(wsDir, "linked-dir"));
      symlinkSync(path.join(outsideDir, "dangling-target.txt"), path.join(wsDir, "dangling.txt"));

      const mock = createMockVsCode(wsDir);
      const provider = new OmegaDiffProvider(mock.vscode, wsDir);

      // 1. Existing file accessed via symlinked directory pointing outside workspaceRoot
      const viaDirLink = provider.registerDiff({
        filePath: path.join(wsDir, "linked-dir", "secret.txt"),
        oldText: "original",
        newText: "pwned"
      });
      const refusedDir = await provider.applyDiff(viaDirLink.id);
      expect(refusedDir.applied).toBe(false);
      expect(refusedDir.error).toMatch(/outside workspace root/);

      // 2. New file under a symlinked directory pointing outside workspaceRoot
      const newUnderLink = provider.registerDiff({
        filePath: path.join(wsDir, "linked-dir", "subdir", "new.txt"),
        oldText: "",
        newText: "pwned"
      });
      const refusedNew = await provider.applyDiff(newUnderLink.id);
      expect(refusedNew.applied).toBe(false);
      expect(refusedNew.error).toMatch(/outside workspace root/);

      // 3. Dangling file symlink pointing outside workspaceRoot
      const viaDangling = provider.registerDiff({
        filePath: path.join(wsDir, "dangling.txt"),
        oldText: "",
        newText: "pwned"
      });
      const refusedDangling = await provider.applyDiff(viaDangling.id);
      expect(refusedDangling.applied).toBe(false);
      expect(refusedDangling.error).toMatch(/outside workspace root/);

      // 4. Legitimate file inside workspaceRoot still applies cleanly
      const valid = provider.registerDiff({
        filePath: path.join(wsDir, "src", "ok.ts"),
        oldText: "",
        newText: "export const ok = true;\n"
      });
      const applied = await provider.applyDiff(valid.id);
      expect(applied.applied).toBe(true);
      provider.dispose();
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("renders a nonce-pinned CSP webview HTML shell", () => {
    const html = renderChatWebviewHtml("abc123nonce");
    expect(html).toContain("script-src 'nonce-abc123nonce'");
    expect(html).toContain('nonce="abc123nonce"');
    expect(html).toContain("Ask Omega about this workspace...");
    expect(html).toContain("Filter sessions...");
    expect(html).toContain('type: "loadSession"');
  });

  it("registers all expected VS Code commands on activation", () => {
    const mock = createMockVsCode("/workspace/demo");
    const { client } = wireInMemoryAcp();
    activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: client });
    for (const cmd of [
      "omega.openChat",
      "omega.attachActiveFile",
      "omega.attachSelection",
      "omega.newSession",
      "omega.cancelTurn",
      "omega.previewDiff",
      "omega.applyDiff"
    ]) {
      expect(mock.registeredCommands.has(cmd), cmd).toBe(true);
    }
  });

  it("B-P0-02: resolves bundled dist/omega-acp.mjs via extensionPath for external user repos", () => {
    const extDir = mkdtempSync(path.join(tmpdir(), "omega-vscode-ext-"));
    const userRepo = mkdtempSync(path.join(tmpdir(), "omega-user-repo-"));
    try {
      mkdirSync(path.join(extDir, "dist"), { recursive: true });
      const bundled = path.join(extDir, "dist", "omega-acp.mjs");
      writeFileSync(bundled, "// bundled acp\n", "utf8");

      // Default empty config resolves bundled script inside extensionPath (not workspace-relative!)
      const resolvedDefault = resolveAcpLaunchConfig({
        configuredCommand: "",
        configuredArgs: [],
        extensionPath: extDir,
        workspaceRoot: userRepo
      });
      expect(resolvedDefault.command).toBe("node");
      expect(resolvedDefault.args).toEqual([bundled]);

      // Legacy broken workspace-relative default is automatically upgraded to bundled script
      const resolvedLegacy = resolveAcpLaunchConfig({
        configuredCommand: "node",
        configuredArgs: ["integrations/acp/omega-acp.mjs"],
        extensionPath: extDir,
        workspaceRoot: userRepo
      });
      expect(resolvedLegacy.command).toBe("node");
      expect(resolvedLegacy.args).toEqual([bundled]);
    } finally {
      rmSync(extDir, { recursive: true, force: true });
      rmSync(userRepo, { recursive: true, force: true });
    }
  });

  it("B-P0-02 & B-P1-11: AcpClient.connect() rejects cleanly on ENOENT without uncaughtException and chatViewProvider surfaces error to webview + toast", async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);

    try {
      const badClient = new AcpClient({
        command: "definitely-nonexistent-omega-binary-xyz-999",
        args: [],
        cwd: tmpdir()
      });
      clients.push(badClient);

      await expect(badClient.connect()).rejects.toThrow(/Failed to start Omega ACP server/i);
      expect(badClient.isConnected).toBe(false);
      expect(badClient.currentSessionId).toBeUndefined();
      expect(uncaught).toEqual([]);

      // Also verify chatViewProvider wraps connect() failure in try/catch, posts error to webview, and shows toast
      const mock = createMockVsCode("/workspace/external");
      const ext = activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: badClient });
      const posted: Array<Record<string, unknown>> = [];
      let onMessage: ((raw: unknown) => void) | undefined;
      const view: VsCodeWebviewView = {
        webview: {
          options: {},
          html: "",
          postMessage: async (m) => {
            posted.push(m as Record<string, unknown>);
            return true;
          },
          onDidReceiveMessage: (listener) => {
            onMessage = listener;
            return { dispose: () => undefined };
          }
        }
      };
      ext.chatProvider.resolveWebviewView(view);

      // Should NOT reject unhandled
      await ext.chatProvider.sendPrompt("hello");
      expect(posted.some((m) => m["type"] === "error" && typeof m["message"] === "string")).toBe(true);
      expect(mock.vscode.window.showErrorMessage).toHaveBeenCalled();

      // Webview message path must also catch errors cleanly
      posted.length = 0;
      onMessage?.({ type: "sendPrompt", text: "second try" });
      await new Promise((r) => setTimeout(r, 150));
      expect(posted.some((m) => m["type"] === "error")).toBe(true);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("B-P1-11: clears stale sessionId on ACP server exit so reconnect creates a fresh session, and webview handles error/thought/tool/diff events", async () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const acpScript = path.join(repoRoot, "integrations", "acp", "omega-acp.mjs");
    const client = new AcpClient({
      command: process.execPath,
      args: [acpScript, "--echo-test"],
      cwd: tmpdir()
    });
    clients.push(client);

    await client.connect();
    const firstSession = await client.newSession(tmpdir(), "default");
    expect(firstSession).toMatch(/^acp_/);
    expect(client.isConnected).toBe(true);

    // Force child exit via shutdown
    const exited = new Promise<void>((resolve) => client.once("exit", () => resolve()));
    await client.dispose();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);

    expect(client.isConnected).toBe(false);
    expect(client.currentSessionId).toBeUndefined();

    // Reconnect and create a fresh session — must NOT reuse stale sessionId
    await client.connect();
    const secondSession = await client.newSession(tmpdir(), "default");
    expect(secondSession).toMatch(/^acp_/);
    expect(secondSession).not.toBe(firstSession);

    const res = await client.prompt([{ type: "text", text: "after reconnect" }]);
    expect(res.stopReason).toBe("end_turn");

    // Webview HTML script handles error, thoughtChunk, toolCall, diffApplied, diffRejected
    const html = renderChatWebviewHtml("test-nonce");
    expect(html).toContain('msg.type === "error"');
    expect(html).toContain('msg.type === "thoughtChunk"');
    expect(html).toContain('msg.type === "toolCall"');
    expect(html).toContain('msg.type === "diffApplied"');
    expect(html).toContain('msg.type === "diffRejected"');
  });
});
