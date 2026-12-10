/**
 * Omega VS Code / Cursor Extension Entry Point.
 *
 * Wires:
 *   - ACP JSON-RPC 2.0 stdio bridge (`AcpClient`)
 *   - Inline diff preview & apply provider (`OmegaDiffProvider`, `omega-diff:` scheme)
 *   - Sidebar chat panel (`OmegaChatViewProvider`, `omega.chatView`)
 *   - Workspace commands (`omega.openChat`, `omega.attachActiveFile`, `omega.newSession`,
 *     `omega.cancelTurn`, `omega.previewDiff`, `omega.applyDiff`)
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { AcpClient, type AcpMode } from "./acpClient.js";
import { OmegaChatViewProvider } from "./chatViewProvider.js";
import { OMEGA_DIFF_SCHEME, OmegaDiffProvider } from "./diffProvider.js";
import type { VsCodeApi, VsCodeExtensionContext } from "./vscode-types.js";

export interface ActivatedOmegaExtension {
  readonly acp: AcpClient;
  readonly diffProvider: OmegaDiffProvider;
  readonly chatProvider: OmegaChatViewProvider;
}

export interface ResolvedAcpLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

const LEGACY_WORKSPACE_ACP_ARG = "integrations/acp/omega-acp.mjs";

/**
 * Resolve the ACP launcher command and arguments so the extension works out-of-the-box
 * in ANY external user repository without relying on workspace-relative monorepo paths.
 */
export function resolveAcpLaunchConfig(options: {
  readonly configuredCommand?: string | undefined;
  readonly configuredArgs?: readonly string[] | undefined;
  readonly extensionPath?: string | undefined;
  readonly workspaceRoot: string;
}): ResolvedAcpLaunch {
  const configuredCmd = (options.configuredCommand ?? "").trim();
  const configuredArgs = [...(options.configuredArgs ?? [])];
  const isLegacyDefault =
    (configuredCmd === "" || configuredCmd === "node") &&
    (configuredArgs.length === 0 ||
      (configuredArgs.length === 1 && configuredArgs[0] === LEGACY_WORKSPACE_ACP_ARG));

  if (!isLegacyDefault && configuredCmd.length > 0) {
    return { command: configuredCmd, args: configuredArgs };
  }

  const extRoot =
    options.extensionPath && options.extensionPath.trim().length > 0
      ? options.extensionPath
      : typeof __dirname === "string"
        ? path.resolve(__dirname, "..")
        : process.cwd();

  const candidates = [
    path.join(extRoot, "dist", "omega-acp.mjs"),
    path.resolve(extRoot, "..", "acp", "omega-acp.mjs"),
    path.join(options.workspaceRoot, LEGACY_WORKSPACE_ACP_ARG)
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { command: "node", args: [candidate] };
    }
  }

  return {
    command: "node",
    args: [path.join(extRoot, "dist", "omega-acp.mjs")]
  };
}

let activeClient: AcpClient | undefined;

export function activateWithApi(
  vscode: VsCodeApi,
  context: VsCodeExtensionContext,
  options: { readonly acpClient?: AcpClient } = {}
): ActivatedOmegaExtension {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  const cfg = vscode.workspace.getConfiguration("omega");
  const configuredCommand = cfg.get<string>("acp.command", "");
  const configuredArgs = cfg.get<string[]>("acp.args", []);
  const launch = resolveAcpLaunchConfig({
    configuredCommand,
    configuredArgs,
    extensionPath: context.extensionPath,
    workspaceRoot
  });
  const defaultMode = cfg.get<AcpMode>("acp.mode", "default") ?? "default";

  const acp = options.acpClient ?? new AcpClient({ command: launch.command, args: launch.args, cwd: workspaceRoot });
  activeClient = acp;

  const diffProvider = new OmegaDiffProvider(vscode, workspaceRoot);
  const chatProvider = new OmegaChatViewProvider({ vscode, acp, diffProvider, workspaceRoot });

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(OMEGA_DIFF_SCHEME, diffProvider),
    vscode.window.registerWebviewViewProvider(OmegaChatViewProvider.viewType, chatProvider),
    vscode.commands.registerCommand("omega.openChat", async () => {
      await vscode.commands.executeCommand("workbench.view.extension.omega-sidebar");
    }),
    vscode.commands.registerCommand("omega.attachActiveFile", () => {
      const attached = chatProvider.attachActiveFile();
      if (!attached) {
        void vscode.window.showWarningMessage("Omega: Open a workspace file to attach it to chat.");
      }
      return attached;
    }),
    vscode.commands.registerCommand("omega.newSession", async () => {
      try {
        if (!acp.isConnected) await acp.connect();
        const id = await acp.newSession(workspaceRoot, defaultMode);
        void vscode.window.showInformationMessage(`Omega ACP session started (${id}).`);
        return id;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Omega: Failed to start ACP session: ${message}`);
        return undefined;
      }
    }),
    vscode.commands.registerCommand("omega.cancelTurn", () => {
      acp.cancel();
    }),
    vscode.commands.registerCommand("omega.previewDiff", async (diffId?: unknown) => {
      if (typeof diffId === "string") {
        return diffProvider.previewDiff(diffId);
      }
      const latest = diffProvider.listPendingDiffs().at(-1);
      return latest ? diffProvider.previewDiff(latest.id) : false;
    }),
    vscode.commands.registerCommand("omega.applyDiff", async (diffId?: unknown) => {
      const targetId = typeof diffId === "string" ? diffId : diffProvider.listPendingDiffs().at(-1)?.id;
      if (!targetId) return { applied: false, error: "No pending diff to apply." };
      return diffProvider.applyDiff(targetId);
    }),
    { dispose: () => { void acp.dispose(); } },
    diffProvider
  );

  return { acp, diffProvider, chatProvider };
}

export function activate(context: VsCodeExtensionContext): ActivatedOmegaExtension {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const vscode = require("vscode") as VsCodeApi;
  return activateWithApi(vscode, context);
}

export async function deactivate(): Promise<void> {
  if (activeClient) {
    await activeClient.dispose();
    activeClient = undefined;
  }
}
