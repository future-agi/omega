import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type DesktopNotificationUrgency = "normal" | "critical";

export interface DesktopNotification {
  readonly title: string;
  readonly body: string;
  readonly subtitle?: string;
  readonly urgency?: DesktopNotificationUrgency;
}

export interface DesktopNotificationCommand {
  readonly platform: NodeJS.Platform;
  readonly supported: boolean;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly reason?: string;
}

export interface DesktopNotificationDelivery {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly command: DesktopNotificationCommand;
  readonly error?: string;
}

export interface DesktopNotificationOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly dryRun?: boolean;
}

const DEFAULT_TIMEOUT_MS = 3_000;

export function buildDesktopNotificationCommand(
  notification: DesktopNotification,
  options: DesktopNotificationOptions = {}
): DesktopNotificationCommand {
  const platform = options.platform ?? process.platform;
  const title = notificationText(notification.title, 90);
  const body = notificationText(notification.body, 320);
  const subtitle = notification.subtitle !== undefined ? notificationText(notification.subtitle, 120) : undefined;

  if (platform === "darwin") {
    const script = [
      `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`,
      subtitle ? `subtitle ${appleScriptString(subtitle)}` : undefined
    ].filter((part): part is string => part !== undefined).join(" ");
    return { platform, supported: true, command: "osascript", args: ["-e", script] };
  }

  if (platform === "linux") {
    return {
      platform,
      supported: true,
      command: "notify-send",
      args: [`--urgency=${notification.urgency === "critical" ? "critical" : "normal"}`, title, body]
    };
  }

  if (platform === "win32") {
    const toastXml = [
      "<toast>",
      "<visual><binding template=\"ToastGeneric\">",
      `<text>${xmlText(title)}</text>`,
      subtitle ? `<text>${xmlText(subtitle)}</text>` : undefined,
      `<text>${xmlText(body)}</text>`,
      "</binding></visual>",
      "</toast>"
    ].filter((part): part is string => part !== undefined).join("");
    const script = [
      "$ErrorActionPreference = 'Stop';",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null;",
      "$xml = [Windows.Data.Xml.Dom.XmlDocument]::new();",
      `$xml.LoadXml(${powerShellString(toastXml)});`,
      "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml);",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Omega').Show($toast);"
    ].join(" ");
    return {
      platform,
      supported: true,
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script]
    };
  }

  return {
    platform,
    supported: false,
    reason: `Desktop notifications are not implemented for ${platform}.`
  };
}

export async function sendDesktopNotification(
  notification: DesktopNotification,
  options: DesktopNotificationOptions = {}
): Promise<DesktopNotificationDelivery> {
  const command = buildDesktopNotificationCommand(notification, options);
  if (!command.supported || command.command === undefined || command.args === undefined) {
    return { ok: false, skipped: true, command, error: command.reason ?? "Desktop notifications are not supported." };
  }
  if (options.dryRun) {
    return { ok: true, skipped: true, command };
  }
  try {
    await execFileAsync(command.command, [...command.args], {
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      windowsHide: true
    });
    return { ok: true, skipped: false, command };
  } catch (error) {
    return { ok: false, skipped: false, command, error: maskCaughtErrorText(error, errorMessage(error)) };
  }
}

function notificationText(value: string, maxLength: number): string {
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`;
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function xmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function powerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
