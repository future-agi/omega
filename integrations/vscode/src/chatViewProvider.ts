/**
 * Sidebar Omega Chat WebviewViewProvider for VS Code and Cursor.
 *
 * Streams ACP responses, supports workspace file context attachments, displays tool
 * permission prompts, and offers one-click inline diff preview and apply controls.
 */

import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  AcpRequestError,
  type AcpClient,
  type AcpMode,
  type AcpPermissionPromptEvent,
  type AcpPromptBlock,
  type AcpSessionSummary,
  type AcpSessionUpdateNotification,
  type AcpToolContent
} from "./acpClient.js";
import { configuredAcpMode } from "./acpMode.js";
import type { OmegaDiffProvider } from "./diffProvider.js";
import type {
  VsCodeApi,
  VsCodeWebviewView,
  VsCodeWebviewViewProvider
} from "./vscode-types.js";

export interface AttachedContextFile {
  readonly uri: string;
  readonly label: string;
  readonly text: string;
  readonly languageId?: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface AcpSessionStore {
  get(): string | undefined;
  set(sessionId: string): void | PromiseLike<void>;
  clear(): void | PromiseLike<void>;
}

export interface AcpModeOption {
  readonly id: AcpMode;
  readonly label: string;
  readonly description: string;
}

/** User-facing names for the permission postures supported by the ACP server. */
export const ACP_MODE_OPTIONS: readonly AcpModeOption[] = [
  { id: "read-only", label: "Ask", description: "Read and answer without changing files" },
  { id: "plan", label: "Plan", description: "Propose changes without applying them" },
  { id: "default", label: "Agent", description: "Ask before risky edits or commands" },
  { id: "auto-edit", label: "Auto-edit", description: "Apply workspace edits without asking" },
  { id: "full-access", label: "Full access", description: "Automatically approve all actions" }
];

/** One changed file on a card of the chat. The whole diff opens in the editor by its id. */
interface DiffCard {
  readonly id: string;
  readonly filePath: string;
  readonly lines: readonly string[];
  /** Changed lines that the card leaves out. */
  readonly more: number;
}

const MAX_CARD_LINES = 20;
const MAX_CARD_CHARS = 4_000;

/** The changed lines between what stays the same at the start and at the end of a file, as a card shows them. */
function changedLines(oldText: string, newText: string): Pick<DiffCard, "lines" | "more"> {
  const before = oldText === "" ? [] : oldText.split("\n");
  const after = newText === "" ? [] : newText.split("\n");
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  const removed = before.slice(start, before.length - end).map((line) => `- ${line}`);
  const added = after.slice(start, after.length - end).map((line) => `+ ${line}`);
  const lines = [...removed.slice(0, MAX_CARD_LINES), ...added.slice(0, MAX_CARD_LINES)];
  return { lines, more: removed.length + added.length - lines.length };
}

function textOf(content: ReadonlyArray<AcpToolContent>): string {
  return content.flatMap((item) => (item.type === "content" ? [item.content.text] : [])).join("\n");
}

function isAcpMode(value: unknown): value is AcpMode {
  return ACP_MODE_OPTIONS.some((option) => option.id === value);
}

export class OmegaChatViewProvider implements VsCodeWebviewViewProvider {
  public static readonly viewType = "omega.chatView";

  private readonly vscode: VsCodeApi;
  private readonly acp: AcpClient;
  private readonly diffProvider: OmegaDiffProvider;
  private readonly workspaceRoot: string;
  private readonly sessionStore: AcpSessionStore | undefined;
  private currentMode: AcpMode;
  private view: VsCodeWebviewView | undefined;
  private attachedFiles: AttachedContextFile[] = [];
  /** The questions of the agent that wait for an answer, as the chat shows them. */
  private readonly questions = new Map<string | number, Record<string, unknown>>();
  private readonly toolKinds = new Map<string, string>();

  constructor(options: {
    readonly vscode: VsCodeApi;
    readonly acp: AcpClient;
    readonly diffProvider: OmegaDiffProvider;
    readonly workspaceRoot: string;
    readonly sessionStore?: AcpSessionStore;
    readonly initialMode?: AcpMode;
  }) {
    this.vscode = options.vscode;
    this.acp = options.acp;
    this.diffProvider = options.diffProvider;
    this.workspaceRoot = options.workspaceRoot;
    this.sessionStore = options.sessionStore;
    this.currentMode = options.initialMode ?? this.acp.currentModeId ?? "default";

    this.acp.on("update", (notification: AcpSessionUpdateNotification) => {
      this.handleAcpUpdate(notification);
    });
    this.acp.on("permissionRequest", (event: AcpPermissionPromptEvent) => {
      this.ask(event);
    });
    this.acp.on("exit", () => {
      this.closeQuestions();
    });
  }

  resolveWebviewView(webviewView: VsCodeWebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = renderChatWebviewHtml(randomBytes(16).toString("hex"));

    webviewView.webview.onDidReceiveMessage((raw) => {
      void this.handleWebviewMessage(raw).catch((error: unknown) => {
        this.reportError(error);
      });
    });
    if (this.acp.isConnected) {
      void this.refreshSessions().catch((error: unknown) => this.reportError(error));
    }
    this.currentMode = this.acp.currentModeId ?? this.currentMode;
    this.post({ type: "modeChanged", modeId: this.currentMode });
    // A view that was closed and opened again starts empty, and the agent still waits.
    for (const question of this.questions.values()) this.post(question);
  }

  /** Put a question of the agent into the chat, with the whole command or the change it is about. */
  private ask({ requestId, sessionId, toolCall, options }: AcpPermissionPromptEvent): void {
    const { toolCallId, title, kind, rawInput, content = [] } = toolCall;
    const command = rawInput?.["command"];
    const details = textOf(content) || (typeof command === "string" ? command : "");
    const question = {
      type: "permissionRequest",
      event: { requestId, sessionId, toolCall: { toolCallId, title, ...(kind !== undefined ? { kind } : {}) }, options },
      details,
      diffs: this.diffCards(content, title)
    };
    this.questions.set(requestId, question);
    this.post(question);
    if (this.view?.visible === false) {
      void this.vscode.window.showInformationMessage(`Omega asks: ${title}`, "Show").then((choice) => {
        if (choice === "Show") this.view?.show?.();
      });
    }
  }

  /** The agent waits for none of its questions any more: the turn or the server ended. */
  private closeQuestions(): void {
    if (this.questions.size === 0) return;
    this.questions.clear();
    this.post({ type: "questionsClosed" });
  }

  private diffCards(content: ReadonlyArray<AcpToolContent>, title: string | undefined): DiffCard[] {
    return content.flatMap((item) => {
      if (item.type !== "diff") return [];
      const { id, filePath } = this.diffProvider.registerDiff({
        filePath: item.path,
        oldText: item.oldText,
        newText: item.newText,
        byAgent: true,
        ...(title !== undefined ? { title } : {})
      });
      return [{ id, filePath: this.relativeLabel(filePath), ...changedLines(item.oldText ?? "", item.newText) }];
    });
  }

  /** Refresh the session picker without starting a new ACP process. */
  async refreshSessions(): Promise<readonly AcpSessionSummary[]> {
    if (!this.acp.isConnected) return [];
    const sessions = await this.acp.listSessions(this.workspaceRoot);
    this.post({ type: "sessionHistory", sessions, activeSessionId: this.acp.currentSessionId });
    return sessions;
  }

  /** Load a prior session and replay its transcript into the sidebar. */
  async loadSession(sessionId: string): Promise<void> {
    if (!this.acp.isConnected) {
      await this.acp.connect();
    }
    this.post({ type: "sessionLoading", sessionId });
    try {
      await this.acp.loadSession(sessionId);
      await this.rememberSession(sessionId);
      this.currentMode = this.acp.currentModeId ?? this.currentMode;
      this.post({ type: "modeChanged", modeId: this.currentMode });
      this.post({ type: "sessionLoaded", sessionId });
      await this.refreshSessions();
    } catch (error: unknown) {
      this.reportError(error);
    }
  }

  /** Attach the active editor's full file as embedded ACP resource context. */
  attachActiveFile(): AttachedContextFile | undefined {
    const editor = this.vscode.window.activeTextEditor;
    if (!editor) return undefined;
    return this.attachContext({
      uri: editor.document.uri.toString(),
      label: this.relativeLabel(editor.document.uri.fsPath),
      text: editor.document.getText(),
      languageId: editor.document.languageId
    });
  }

  /** Attach only the active editor selection, preserving the source path and line range. */
  attachSelection(): AttachedContextFile | undefined {
    const editor = this.vscode.window.activeTextEditor;
    const selection = editor?.selection;
    if (!editor || !selection || selection.isEmpty || selection.start === undefined || selection.end === undefined) {
      return undefined;
    }
    const startLine = selection.start.line + 1;
    const endLine = selection.end.line + 1;
    return this.attachContext({
      uri: editor.document.uri.toString(),
      label: `${this.relativeLabel(editor.document.uri.fsPath)}:${startLine}-${endLine}`,
      text: editor.document.getText(selection),
      languageId: editor.document.languageId,
      startLine,
      endLine
    });
  }

  private relativeLabel(filePath: string): string {
    return path.relative(this.workspaceRoot, filePath) || path.basename(filePath);
  }

  private attachContext(entry: AttachedContextFile): AttachedContextFile {
    this.attachedFiles = [...this.attachedFiles.filter((f) => f.uri !== entry.uri), entry];
    this.post({
      type: "contextUpdated",
      files: this.attachedFiles.map((f) => ({ uri: f.uri, label: f.label }))
    });
    return entry;
  }

  async sendPrompt(text: string): Promise<void> {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;

    try {
      await this.ensureSession();
      this.currentMode = this.acp.currentModeId ?? this.currentMode;
      this.post({ type: "modeChanged", modeId: this.currentMode });

      const blocks: AcpPromptBlock[] = [{ type: "text", text: trimmed }];
      for (const file of this.attachedFiles) {
        const uri = file.startLine !== undefined && file.endLine !== undefined
          ? `${file.uri}#L${file.startLine}-L${file.endLine}`
          : file.uri;
        blocks.push({
          type: "resource",
          resource: { uri, text: file.text }
        });
      }
      this.attachedFiles = [];
      this.post({ type: "contextUpdated", files: [] });
      this.post({ type: "turnStarted", prompt: trimmed });

      const result = await this.acp.prompt(blocks).finally(() => this.closeQuestions());
      this.post({ type: "turnEnded", stopReason: result.stopReason, usage: result.usage });
      await this.refreshSessions();
    } catch (error: unknown) {
      this.reportError(error);
    }
  }

  async rememberSession(sessionId = this.acp.currentSessionId): Promise<void> {
    if (sessionId) await this.sessionStore?.set(sessionId);
  }

  private async ensureSession(): Promise<void> {
    if (!this.acp.isConnected) {
      await this.acp.connect();
    }
    if (this.acp.currentSessionId) return;

    const savedSessionId = this.sessionStore?.get()?.trim();
    if (savedSessionId) {
      try {
        await this.acp.loadSession(savedSessionId);
        return;
      } catch (error: unknown) {
        if (!isSessionNotFound(error)) throw error;
        await this.sessionStore?.clear();
        void this.vscode.window.showInformationMessage(
          "Omega: The previous ACP session was unavailable; started a new session."
        );
      }
    }

    await this.acp.newSession(this.workspaceRoot, configuredAcpMode(this.vscode));
    await this.rememberSession();
  }

  private async setMode(modeId: AcpMode): Promise<void> {
    if (!this.acp.isConnected) {
      await this.acp.connect();
    }
    if (!this.acp.currentSessionId) {
      await this.acp.newSession(this.workspaceRoot, modeId);
      await this.rememberSession();
    } else {
      await this.acp.setMode(modeId);
    }
    this.currentMode = this.acp.currentModeId ?? modeId;
    this.post({ type: "modeChanged", modeId: this.currentMode });
  }

  private reportError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.post({ type: "error", message });
    void this.vscode.window.showErrorMessage?.(`Omega: ${message}`);
  }

  private handleAcpUpdate(notification: AcpSessionUpdateNotification): void {
    const { update } = notification;
    if (update.sessionUpdate === "current_mode_update" && update.currentModeId) {
      this.currentMode = update.currentModeId;
      this.post({ type: "modeChanged", modeId: this.currentMode });
      return;
    }
    if (
      update.sessionUpdate === "user_message_chunk" &&
      update.content &&
      !Array.isArray(update.content) &&
      "text" in update.content
    ) {
      this.post({ type: "userChunk", text: update.content.text });
      return;
    }
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content &&
      !Array.isArray(update.content) &&
      "text" in update.content
    ) {
      this.post({ type: "assistantChunk", text: update.content.text });
      return;
    }
    if (
      update.sessionUpdate === "agent_thought_chunk" &&
      update.content &&
      !Array.isArray(update.content) &&
      "text" in update.content
    ) {
      this.post({ type: "thoughtChunk", text: update.content.text });
      return;
    }
    if (update.sessionUpdate === "plan") {
      this.post({ type: "plan", entries: update.entries ?? [] });
      return;
    }
    if (update.sessionUpdate === "tool_call") {
      if (update.toolCallId !== undefined && update.kind !== undefined) {
        this.toolKinds.set(update.toolCallId, update.kind);
      }
      this.post({
        type: "toolCall",
        toolCallId: update.toolCallId,
        title: update.title,
        status: update.status
      });
      return;
    }
    if (update.sessionUpdate === "tool_call_update") {
      const content = Array.isArray(update.content) ? (update.content as ReadonlyArray<AcpToolContent>) : [];
      // What a command printed and why something failed is for the person; what a search found is for the model.
      const isShown = update.status === "failed" || this.toolKinds.get(update.toolCallId ?? "") === "execute";
      const text = isShown ? textOf(content) : "";
      this.post({
        type: "toolCallUpdate",
        toolCallId: update.toolCallId,
        title: update.title,
        status: update.status,
        diffs: this.diffCards(content, update.title),
        text: text.length > MAX_CARD_CHARS ? `${text.slice(0, MAX_CARD_CHARS)}\n…` : text
      });
    }
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) return;
    const msg = raw as Record<string, unknown>;
    try {
      switch (msg["type"]) {
        case "sendPrompt":
          if (typeof msg["text"] === "string") {
            await this.sendPrompt(msg["text"]);
          }
          break;
        case "setMode":
          if (isAcpMode(msg["modeId"])) {
            await this.setMode(msg["modeId"]);
          }
          break;
        case "cancelTurn":
          this.acp.cancel();
          break;
        case "refreshSessions":
          await this.refreshSessions();
          break;
        case "loadSession":
          if (typeof msg["sessionId"] === "string") {
            await this.loadSession(msg["sessionId"]);
          }
          break;
        case "attachActiveFile":
          this.attachActiveFile();
          break;
        case "attachSelection":
          this.attachSelection();
          break;
        case "previewDiff":
          if (typeof msg["diffId"] === "string") {
            await this.diffProvider.previewDiff(msg["diffId"]);
          }
          break;
        case "permissionDecision":
          if (msg["requestId"] !== undefined) {
            const opt = typeof msg["optionId"] === "string" ? msg["optionId"] : null;
            this.questions.delete(msg["requestId"] as string | number);
            this.acp.respondPermission(msg["requestId"] as string | number, opt);
          }
          break;
        default:
          break;
      }
    } catch (error: unknown) {
      this.reportError(error);
    }
  }

  private post(message: Record<string, unknown>): void {
    void this.view?.webview.postMessage(message);
  }
}

function isSessionNotFound(error: unknown): boolean {
  return error instanceof AcpRequestError && (error.code === -32001 || /Unknown sessionId/i.test(error.message));
}

export function renderChatWebviewHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Omega Chat</title>
<style>
  body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); margin: 0; padding: 10px; display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; }
  #messages { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding-bottom: 10px; }
  .msg { padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; font-size: 13px; }
  .user { background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
  .assistant { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border, #333); }
  .thought { background: transparent; border-left: 2px solid var(--vscode-descriptionForeground, #888); color: var(--vscode-descriptionForeground, #999); font-style: italic; font-size: 12px; }
  .error { background: var(--vscode-inputValidation-errorBackground, #5a1d1d); border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100); color: var(--vscode-errorForeground, #f48771); }
  .status { font-size: 12px; color: var(--vscode-descriptionForeground, #aaa); }
  .card { padding: 8px; border-radius: 6px; border: 1px solid var(--vscode-focusBorder, #7857fc); font-size: 12px; display: flex; flex-direction: column; gap: 6px; }
  .card pre { margin: 0; max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-family: var(--vscode-editor-font-family, monospace); color: var(--vscode-foreground); }
  .card pre .removed { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
  .card pre .added { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
  .plan-card { border-color: var(--vscode-textLink-foreground, #4daafc); }
  .plan-list { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
  .plan-entry { color: var(--vscode-foreground); }
  .plan-entry[data-status="completed"] { color: var(--vscode-descriptionForeground, #aaa); }
  .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  #history { border-bottom: 1px solid var(--vscode-panel-border, #333); padding-bottom: 8px; margin-bottom: 8px; }
  #history-header { justify-content: space-between; font-size: 12px; font-weight: 600; margin-bottom: 6px; }
  #session-filter { width: 100%; box-sizing: border-box; margin-bottom: 6px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, #444); border-radius: 4px; padding: 5px 6px; }
  #session-list { display: flex; flex-direction: column; gap: 3px; max-height: 150px; overflow-y: auto; }
  .session-item { display: flex; flex-direction: column; align-items: flex-start; width: 100%; background: transparent; color: var(--vscode-foreground); border: 1px solid transparent; text-align: left; padding: 5px 6px; }
  .session-item.active { border-color: var(--vscode-focusBorder, #7857fc); }
  .session-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; width: 100%; }
  .session-meta { color: var(--vscode-descriptionForeground, #aaa); font-size: 10px; margin-top: 2px; }
  button { background: var(--vscode-button-background, #7857fc); color: var(--vscode-button-foreground, #fff); border: none; border-radius: 4px; padding: 4px 10px; cursor: pointer; font-size: 12px; }
  button.secondary { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); }
  #modeBar { display: flex; align-items: center; gap: 6px; padding-bottom: 8px; }
  #modeBar label { font-size: 12px; color: var(--vscode-descriptionForeground, #aaa); }
  #mode { flex: 1; min-width: 0; background: var(--vscode-dropdown-background, var(--vscode-input-background)); color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground)); border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, #444)); border-radius: 4px; padding: 4px 6px; }
  #modeDescription { padding-bottom: 8px; }
  #composer { display: flex; flex-direction: column; gap: 6px; border-top: 1px solid var(--vscode-panel-border, #333); padding-top: 8px; }
  textarea { width: 100%; min-height: 60px; box-sizing: border-box; resize: vertical; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, #444); border-radius: 4px; padding: 6px; font-family: inherit; }
</style>
</head>
<body>
  <section id="history">
    <div id="history-header" class="row">
      <span>Session history</span>
      <button id="refresh-sessions" class="secondary">Refresh</button>
    </div>
    <input id="session-filter" type="search" placeholder="Filter sessions..." aria-label="Filter sessions">
    <div id="session-list"></div>
  </section>
  <div id="modeBar">
    <label for="mode">Mode</label>
    <select id="mode" aria-label="Omega permission mode">
      <option value="read-only">Ask</option>
      <option value="plan">Plan</option>
      <option value="default">Agent</option>
      <option value="auto-edit">Auto-edit</option>
      <option value="full-access">Full access</option>
    </select>
  </div>
  <div id="modeDescription" class="status"></div>
  <div id="context" class="row"></div>
  <div id="messages"></div>
  <div id="composer">
    <textarea id="input" placeholder="Ask Omega about this workspace..."></textarea>
    <div class="row">
      <button id="send">Send</button>
      <button id="attach" class="secondary">+ Active File</button>
      <button id="attachSelection" class="secondary">+ Selection</button>
      <button id="cancel" class="secondary">Cancel</button>
    </div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const messages = document.getElementById("messages");
  const contextEl = document.getElementById("context");
  const modeSelect = document.getElementById("mode");
  const modeDescription = document.getElementById("modeDescription");
  const input = document.getElementById("input");
  const sessionList = document.getElementById("session-list");
  const sessionFilter = document.getElementById("session-filter");
  const modeDescriptions = {
    "read-only": "Read and answer without changing files",
    "plan": "Propose changes without applying them",
    "default": "Ask before risky edits or commands",
    "auto-edit": "Apply workspace edits without asking",
    "full-access": "Automatically approve all actions"
  };
  let activeAssistant = null;
  let activeThought = null;
  let activeSessionId = null;
  let sessionItems = [];
  let activePlan = null;
  const toolCards = new Map();
  const questionCards = new Map();
  const statusWords = { pending: "waiting", in_progress: "running", completed: "done", failed: "failed" };

  function showTool(msg) {
    // Some models count their calls anew in each turn: the same id again is another call, with a card of its own.
    if (msg.type === "toolCall") toolCards.delete(msg.toolCallId);
    let tool = toolCards.get(msg.toolCallId);
    if (!tool) {
      const card = document.createElement("div");
      card.className = "card status";
      const label = document.createElement("div");
      const body = document.createElement("div");
      card.append(label, body);
      messages.appendChild(card);
      tool = { label, body, title: "" };
      toolCards.set(msg.toolCallId, tool);
      // What the agent says next stands below the card.
      activeAssistant = null;
      activeThought = null;
    }
    if (msg.title) tool.title = msg.title;
    tool.label.textContent = (tool.title || "Tool") + (statusWords[msg.status] ? " — " + statusWords[msg.status] : "");
    const parts = [...(msg.diffs || []).map(renderDiff), ...(msg.text ? [renderText(msg.text)] : [])];
    if (parts.length > 0) tool.body.replaceChildren(...parts);
  }

  function renderText(text) {
    const pre = document.createElement("pre");
    pre.textContent = text;
    return pre;
  }

  function renderDiff(diff) {
    const box = document.createElement("div");
    const pre = document.createElement("pre");
    for (const line of diff.lines) {
      const row = document.createElement("div");
      row.className = line.startsWith("-") ? "removed" : "added";
      row.textContent = line;
      pre.appendChild(row);
    }
    if (diff.more > 0) {
      const row = document.createElement("div");
      row.textContent = "… and " + diff.more + " more changed lines";
      pre.appendChild(row);
    }
    const show = document.createElement("button");
    show.className = "secondary";
    show.textContent = "Show change: " + diff.filePath;
    show.onclick = () => vscode.postMessage({ type: "previewDiff", diffId: diff.id });
    box.append(pre, show);
    return box;
  }

  function closeQuestions() {
    for (const card of questionCards.values()) card.remove();
    questionCards.clear();
  }

  function renderPlan(entries) {
    if (!Array.isArray(entries) || entries.length === 0) {
      activePlan?.remove();
      activePlan = null;
      return;
    }
    if (!activePlan) {
      activePlan = document.createElement("div");
      activePlan.className = "card plan-card";
      messages.insertBefore(activePlan, messages.firstChild);
    }
    activePlan.replaceChildren();
    const heading = document.createElement("strong");
    heading.textContent = "Plan";
    const list = document.createElement("ul");
    list.className = "plan-list";
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const row = document.createElement("li");
      const status = typeof entry.status === "string" ? entry.status : "pending";
      const glyph = status === "completed" ? "✓" : status === "in_progress" ? "⟳" : "○";
      row.className = "plan-entry";
      row.dataset.status = status;
      row.textContent = glyph + " " + (typeof entry.content === "string" ? entry.content : "Untitled step");
      list.appendChild(row);
    }
    activePlan.append(heading, list);
  }

  function renderSessionList() {
    const query = (sessionFilter.value || "").trim().toLowerCase();
    sessionList.textContent = "";
    for (const session of sessionItems) {
      const title = session.title || "New session";
      const cwd = session.cwd || "";
      if (query && !(title + " " + cwd).toLowerCase().includes(query)) continue;
      const item = document.createElement("button");
      item.className = "session-item" + (session.sessionId === activeSessionId ? " active" : "");
      const titleEl = document.createElement("span");
      titleEl.className = "session-title";
      titleEl.textContent = title;
      const metaEl = document.createElement("span");
      metaEl.className = "session-meta";
      metaEl.textContent = cwd + (session.updatedAt ? " · " + new Date(session.updatedAt).toLocaleString() : "");
      item.append(titleEl, metaEl);
      item.onclick = () => vscode.postMessage({ type: "loadSession", sessionId: session.sessionId });
      sessionList.appendChild(item);
    }
  }

  document.getElementById("refresh-sessions").addEventListener("click", () => vscode.postMessage({ type: "refreshSessions" }));
  sessionFilter.addEventListener("input", renderSessionList);
  document.getElementById("send").addEventListener("click", () => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    vscode.postMessage({ type: "sendPrompt", text });
  });
  modeSelect.addEventListener("change", () => {
    const modeId = modeSelect.value;
    modeDescription.textContent = modeDescriptions[modeId] || "";
    vscode.postMessage({ type: "setMode", modeId });
  });
  document.getElementById("attach").addEventListener("click", () => vscode.postMessage({ type: "attachActiveFile" }));
  document.getElementById("attachSelection").addEventListener("click", () => vscode.postMessage({ type: "attachSelection" }));
  document.getElementById("cancel").addEventListener("click", () => vscode.postMessage({ type: "cancelTurn" }));

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "sessionHistory" && Array.isArray(msg.sessions)) {
      sessionItems = msg.sessions;
      activeSessionId = msg.activeSessionId || null;
      renderSessionList();
    } else if (msg.type === "sessionLoading") {
      activeSessionId = msg.sessionId || null;
      messages.textContent = "";
      toolCards.clear();
      closeQuestions();
      activeAssistant = null;
      activeThought = null;
      renderSessionList();
    } else if (msg.type === "sessionLoaded") {
      activeSessionId = msg.sessionId || activeSessionId;
      renderSessionList();
    } else if (msg.type === "modeChanged" && typeof msg.modeId === "string") {
      modeSelect.value = msg.modeId;
      modeDescription.textContent = modeDescriptions[msg.modeId] || "";
    } else if (msg.type === "contextUpdated") {
      contextEl.textContent = msg.files.map((f) => "@" + f.label).join(" ");
    } else if (msg.type === "plan") {
      renderPlan(msg.entries);
    } else if (msg.type === "turnStarted") {
      const el = document.createElement("div");
      el.className = "msg user";
      el.textContent = msg.prompt;
      messages.appendChild(el);
      activeThought = null;
      activeAssistant = null;
    } else if (msg.type === "userChunk") {
      const el = document.createElement("div");
      el.className = "msg user";
      el.textContent = msg.text || "";
      messages.appendChild(el);
      activeAssistant = null;
      activeThought = null;
    } else if (msg.type === "thoughtChunk") {
      if (!activeThought) {
        activeThought = document.createElement("div");
        activeThought.className = "msg thought";
        messages.appendChild(activeThought);
      }
      activeThought.textContent += msg.text || "";
    } else if (msg.type === "assistantChunk") {
      activeThought = null;
      if (!activeAssistant) {
        activeAssistant = document.createElement("div");
        activeAssistant.className = "msg assistant";
        messages.appendChild(activeAssistant);
      }
      activeAssistant.textContent += msg.text || "";
    } else if (msg.type === "turnEnded") {
      activeAssistant = null;
      activeThought = null;
    } else if (msg.type === "error") {
      activeAssistant = null;
      activeThought = null;
      const errEl = document.createElement("div");
      errEl.className = "msg error";
      errEl.textContent = "Error: " + (msg.message || "Unknown ACP error");
      messages.appendChild(errEl);
    } else if (msg.type === "toolCall" || msg.type === "toolCallUpdate") {
      showTool(msg);
    } else if (msg.type === "questionsClosed") {
      closeQuestions();
    } else if (msg.type === "permissionRequest") {
      const card = document.createElement("div");
      card.className = "card";
      card.setAttribute("role", "group");
      const heading = document.createElement("strong");
      heading.textContent = "Omega asks: " + msg.event.toolCall.title;
      card.setAttribute("aria-label", heading.textContent);
      card.append(heading, ...(msg.details ? [renderText(msg.details)] : []), ...(msg.diffs || []).map(renderDiff));
      const row = document.createElement("div");
      row.className = "row";
      for (const opt of msg.event.options) {
        const btn = document.createElement("button");
        btn.textContent = opt.name;
        if (!String(opt.kind).startsWith("allow")) btn.className = "secondary";
        btn.onclick = () => {
          vscode.postMessage({ type: "permissionDecision", requestId: msg.event.requestId, optionId: opt.optionId });
          questionCards.delete(msg.event.requestId);
          card.remove();
        };
        row.appendChild(btn);
      }
      card.appendChild(row);
      questionCards.get(msg.event.requestId)?.remove();
      questionCards.set(msg.event.requestId, card);
      messages.appendChild(card);
      card.scrollIntoView?.({ block: "nearest" });
    }
  });
</script>
</body>
</html>`;
}
