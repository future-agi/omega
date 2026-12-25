import { rateAskedLine, rateConfinedLine, type LocalSandbox } from "@omega/core";
import { ownField } from "../own-fields.js";

/** The part of a sandbox confinement report this posture reads: chat's shell and its Linux mount namespace, when reported. */
export interface ShellMountNamespaceReport {
  readonly shell: {
    readonly writeConfinement?: "enforced" | "unenforced";
    readonly mountNamespace?: { readonly enforced: boolean };
  };
}

/**
 * Whether chat asks before every command: a report says that chat's shell runs WITHOUT its Linux mount namespace. No mount
 * namespace report (Windows, macOS, or confinement switched off) is false, and so is a namespace without Landlock beside
 * it: there a command is asked about for what it does. {@link chatShellConfined} is the other question, whether a kernel
 * holds the shell, and the two can both be false.
 */
export function confinementReportUnconfined(report: ShellMountNamespaceReport): boolean {
  const mount = report.shell.mountNamespace;
  return mount !== undefined && !mount.enforced;
}

/**
 * Whether a confinement report says the sandbox starts no command: `required` where the host lacks a part of the
 * confinement, or a network rule the host cannot keep.
 */
export function confinementReportRefusesCommands(report: ShellMountNamespaceReport & { readonly shell: { readonly requested?: string }; readonly network?: { readonly enforcement: string } }): boolean {
  return ownField(report, "network")?.enforcement === "refused" || (report.shell.requested === "required" && confinementReportUnconfined(report));
}

/**
 * Whether the sandbox reports that chat's shell runs WITHOUT its Linux mount namespace (user namespaces unavailable,
 * tools missing, or the plan failed), so home credential stores stay readable to a command and chat asks before every
 * one. Off Linux, or with confinement switched off, there is no report and this is false. A report that cannot be read
 * counts as unconfined (fail closed).
 */
export function chatShellUnconfined(sandbox: LocalSandbox): boolean {
  const describe = (sandbox as { describeConfinement?: unknown }).describeConfinement;
  if (typeof describe !== "function") return false;
  try {
    return confinementReportUnconfined(describe.call(sandbox) as ReturnType<LocalSandbox["describeConfinement"]>);
  } catch {
    return true;
  }
}

/** {@link confinementReportRefusesCommands} for a sandbox; false where it has no report that can be read. */
export function chatShellRefusesCommands(sandbox: LocalSandbox): boolean {
  try {
    return confinementReportRefusesCommands(sandbox.describeConfinement());
  } catch {
    return false;
  }
}

/**
 * Whether the sandbox reports that a kernel sandbox confines what chat's shell writes, and that its mount
 * namespace is not missing. Windows never does. A sandbox without a report, or with one that cannot be read, does not say so.
 */
export function chatShellConfined(sandbox: LocalSandbox): boolean {
  const describe = (sandbox as { describeConfinement?: unknown }).describeConfinement;
  if (typeof describe !== "function") return false;
  try {
    const report = describe.call(sandbox) as ReturnType<LocalSandbox["describeConfinement"]>;
    return report.shell.writeConfinement === "enforced" && !confinementReportUnconfined(report);
  } catch {
    return false;
  }
}

/** Rates a command line a person can be asked about, for the place it runs in: a kernel sandbox when `isConfined`. */
export function rateLineWhereItRuns<T>(isConfined: boolean, rate: () => T): T {
  return rateAskedLine(() => (isConfined ? rateConfinedLine(rate) : rate()));
}
