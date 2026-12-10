/**
 * Computer use for Omega agents: an agent operates a sandboxed Linux desktop by screenshots, mouse and
 * keyboard. The desktop is a Docker container with no network; every action passes a per-action
 * approval policy, lands in a numbered session record, and stops while a person has taken over.
 */
import { markComputerUseProviderLoaded } from "@omega/core";

markComputerUseProviderLoaded();

export * from "./actions.js";
export * from "./agent.js";
export * from "./command-runner.js";
export * from "./controller.js";
export * from "./desktop.js";
export * from "./docker-desktop.js";
export { ComputerFileTransferError, DEFAULT_COMPUTER_FILE_ROOT, OMEGA_COMPUTER_MAX_FILE_BYTES, type ComputerFileTransferReason } from "./file-transfer.js";
export * from "./governance.js";
export * from "./image.js";
export type { InputSessionHandlers, InputSessionProcess, InputSessionSpawner } from "./input-session.js";
export * from "./native.js";
export * from "./native-anthropic.js";
export * from "./native-gemini.js";
export * from "./native-openai.js";
export * from "./policy.js";
export { COMPUTER_IMAGE_LIMITS, ComputerImageScaleError, fitScale, fittedSize, ScreenScaler, type ComputerImageLimit, type ComputerImageLimitName } from "./screen-scale.js";
export { SandboxComputerDesktop, type SandboxExec, type SandboxStream, type SandboxComputerDesktopOptions } from "./sandbox-desktop.js";
export { createMachineDesktop, machineExecStream, type MachineExecStreamOptions, type CreateMachineDesktopOptions, type MachineDesktop, type MachineDesktopClosed, type MachineDesktopHandle } from "./machine-desktop.js";
export { waitForStillScreen, waitForWindowTitle, type WaitForStillOptions, type WaitForStillResult, type WaitForWindowOptions, type WaitForWindowResult } from "./desktop-wait.js";
export { sandboxExecFromProvider, ComputerDesktopError, type ComputerDesktopErrorReason, type SandboxExecFromProviderOptions } from "./sandbox-provider-exec.js";
export * from "./session-record.js";
export * from "./session-replay.js";
export * from "./tools.js";
export { openBrowserViewer, VIEWER_TOKEN_TTL_MS, type BrowserViewer, type ViewerBridgeOptions, type ViewerControl } from "./viewer-bridge.js";
export { openVncViewer, vncPassword, type VncViewerHost } from "./vnc-tunnel.js";
export { xdotoolCommand } from "./xdotool.js";
export * from "./traject-hook.js";
