import type { MachineErrorCode } from "@omega/core";

/** Why a file transfer was refused or failed. */
export type ComputerFileTransferReason = "invalid_path" | "link" | "not_regular_file" | "not_found" | "too_large" | "failed" | "unconfirmed";

/**
 * Why a desktop could not be set up or a call on it failed. A Core machine refusal that has no reason of its own carries
 * the machine error's `code` as its reason.
 */
export type ComputerDesktopErrorReason =
  | "provider_cannot_host_desktop"
  | "root_user_refused"
  | "image_missing"
  | "docker_unavailable"
  | "display_not_ready"
  | "exec_timed_out"
  | "wait_timeout"
  | "machine_not_released"
  | "viewer_already_open"
  | "desktop_start_failed"
  | "person_in_control"
  | "app_not_installed"
  | "app_start_failed"
  | ComputerFileTransferReason
  | MachineErrorCode;

/** The refusal of the agent's input while the person has the desktop in the viewer: `person_in_control`. */
export const PERSON_IN_CONTROL_MESSAGE = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";

/** The `person_in_control` message for a `type` that Take over stopped part-way: how many of its characters (code points) were typed. */
export function personInControlTypedMessage(typed: number, total: number): string {
  return `The person has control of the desktop in the viewer. ${typed} of ${total} characters were typed; wait for Hand back, then type the rest.`;
}

/**
 * A desktop that cannot be set up as asked, or a call on it that failed. `reason` is the one fixed code a caller branches on,
 * and the message holds nothing the provider returned. When a Core `MachineError` is the root cause it is the `cause`.
 */
export class ComputerDesktopError extends Error {
  override name: string = "ComputerDesktopError";
  readonly reason: ComputerDesktopErrorReason;
  /** The ownership label (`omega.machine.nonce`) of a machine that was not released, for a leftover check. */
  readonly nonce?: string;
  /** The errors of the cleanup steps that failed, when a close or a failed start could not finish its teardown. */
  readonly cleanupErrors?: readonly unknown[];
  /**
   * For a `person_in_control` refusal of a `type` that Take over stopped part-way: the characters (code points) already typed. The rest,
   * `Array.from(text).slice(typed)`, is what to type after Hand back.
   */
  declare readonly typed?: number;
  constructor(
    reason: ComputerDesktopErrorReason,
    message: string,
    options?: { readonly cause?: unknown; readonly nonce?: string; readonly cleanupErrors?: readonly unknown[]; readonly typed?: number }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.reason = reason;
    if (options?.nonce !== undefined) this.nonce = options.nonce;
    if (options?.cleanupErrors !== undefined) this.cleanupErrors = options.cleanupErrors;
    if (options?.typed !== undefined) this.typed = options.typed;
  }
}
