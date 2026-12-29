import path from "node:path";
import { restrictingVariables } from "./restricting-environment.js";
import { resolveScheduledTaskStorePath } from "./chat/scheduler-store.js";
import {
  resolveDurableTaskSchedulesPath,
  resolveScheduleDaemonHeartbeatPath
} from "./schedule-daemon.js";
import { resolveSessionHandoffStorePath } from "./chat/session-handoff.js";

export type PersonalServicePlatform = "launchd" | "systemd" | "windows-task";

/**
 * W2-08 — what the armed personal service drains on a clock (schedules fire without a terminal).
 * `omega personal start` arms the schedule daemon against these workspace paths; the TUI's
 * "⏰ daemon armed" chip reads the heartbeat file.
 */
export interface PersonalServiceSchedulePlan {
  readonly scheduledTaskStorePath: string;
  readonly durableTaskSchedulesPath: string;
  readonly handoffStorePath: string;
  readonly heartbeatPath: string;
}

export interface PersonalServiceCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface PersonalServicePlan {
  readonly serviceName: string;
  readonly platform: PersonalServicePlatform;
  readonly label: string;
  readonly installPath: string;
  readonly workingDirectory: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly logPath?: string | undefined;
  readonly errorLogPath?: string | undefined;
  /** What limits Omega in the shell the plan is made in. The service keeps it: it starts with nothing else of that shell. */
  readonly environment: Readonly<Record<string, string>>;
  readonly content: string;
  readonly activateCommands: readonly PersonalServiceCommand[];
  readonly deactivateCommands: readonly PersonalServiceCommand[];
  readonly postUninstallCommands: readonly PersonalServiceCommand[];
  /** The schedule-daemon seam the service drains once running (W2-08). */
  readonly scheduleDaemon: PersonalServiceSchedulePlan;
}

export interface PersonalServicePlanOptions {
  readonly nodePath: string;
  readonly cliPath: string;
  readonly cwd: string;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

const SERVICE_VALUE_FLAGS = new Set(["--platform", "--name", "--label", "--service-dir", "--log-dir"]);
const SERVICE_BOOLEAN_FLAGS = new Set(["--activate", "--dry-run", "--json"]);
const MANAGED_SERVICE_ENV_NAMES = [
  "OMEGA_MANAGED_SETTINGS_PATH",
  "OMEGA_MANAGED_POLICY_CACHE_PATH",
  "OMEGA_SHELL_CONFINEMENT",
  "OMEGA_LOCAL_ONLY"
] as const;
type ManagedServiceEnvironment = Readonly<Record<(typeof MANAGED_SERVICE_ENV_NAMES)[number], string>>;

function managedServiceEnvironment(env: NodeJS.ProcessEnv | undefined): ManagedServiceEnvironment {
  const selected: Record<string, string> = {};
  for (const name of MANAGED_SERVICE_ENV_NAMES) {
    const value = env?.[name];
    if (value !== undefined) selected[name] = value;
  }
  return selected as ManagedServiceEnvironment;
}


export function createPersonalServicePlan(args: readonly string[], options: PersonalServicePlanOptions): PersonalServicePlan {
  const platform = servicePlatform(valueAfter(args, "--platform"), options.platform);
  const serviceName = valueAfter(args, "--name") ?? "omega-personal";
  const label = valueAfter(args, "--label") ?? defaultLabel(platform, serviceName);
  const workingDirectory = options.cwd;
  const command = options.nodePath;
  const superviseArgs = [options.cliPath, "personal", "supervise", ...serviceSuperviseArgs(args)];
  const serviceEnv = managedServiceEnvironment(options.env);
  // W2-08 — the service runs from this workspace, so its schedule daemon drains these paths.
  const environment = restrictingVariables(options.env ?? {});
  const scheduleDaemon: PersonalServiceSchedulePlan = {
    scheduledTaskStorePath: resolveScheduledTaskStorePath(workingDirectory),
    durableTaskSchedulesPath: resolveDurableTaskSchedulesPath(workingDirectory),
    handoffStorePath: resolveSessionHandoffStorePath(workingDirectory),
    heartbeatPath: resolveScheduleDaemonHeartbeatPath(workingDirectory)
  };
  const paths = servicePaths(platform, {
    homeDir: options.homeDir,
    serviceName,
    label,
    serviceDir: valueAfter(args, "--service-dir"),
    logDir: valueAfter(args, "--log-dir"),
    env: options.env
  });

  if (platform === "launchd") {
    const content = launchdPlist({
      environment,
      label,
      command,
      args: superviseArgs,
      workingDirectory,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath,
      env: serviceEnv
    });
    const launchdTarget = `gui/${process.getuid?.() ?? "$UID"}`;
    return {
      serviceName,
      platform,
      label,
      installPath: paths.installPath,
      workingDirectory,
      command,
      args: superviseArgs,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath,
      environment,
      content,
      activateCommands: [
        { command: "launchctl", args: ["bootstrap", launchdTarget, paths.installPath] },
        { command: "launchctl", args: ["enable", `${launchdTarget}/${label}`] },
        { command: "launchctl", args: ["kickstart", "-k", `${launchdTarget}/${label}`] }
      ],
      deactivateCommands: [{ command: "launchctl", args: ["bootout", `${launchdTarget}/${label}`] }],
      postUninstallCommands: [],
      scheduleDaemon
    };
  }

  if (platform === "systemd") {
    const content = systemdUnit({
      environment,
      label,
      command,
      args: superviseArgs,
      workingDirectory,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath,
      env: serviceEnv
    });
    return {
      serviceName,
      platform,
      label,
      installPath: paths.installPath,
      workingDirectory,
      command,
      args: superviseArgs,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath,
      environment,
      content,
      activateCommands: [
        { command: "systemctl", args: ["--user", "daemon-reload"] },
        { command: "systemctl", args: ["--user", "enable", "--now", path.basename(paths.installPath)] }
      ],
      deactivateCommands: [{ command: "systemctl", args: ["--user", "disable", "--now", path.basename(paths.installPath)] }],
      postUninstallCommands: [{ command: "systemctl", args: ["--user", "daemon-reload"] }],
      scheduleDaemon
    };
  }

  const content = windowsTaskScript({
    environment,
    label,
    command,
    args: superviseArgs,
    workingDirectory,
    env: serviceEnv
  });
  return {
    serviceName,
    platform,
    label,
    installPath: paths.installPath,
    workingDirectory,
    command,
    args: superviseArgs,
    environment,
    content,
    activateCommands: [{ command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", paths.installPath] }],
    deactivateCommands: [
      {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Unregister-ScheduledTask -TaskName ${powerShellString(label)} -Confirm:$false -ErrorAction SilentlyContinue`
        ]
      }
    ],
    postUninstallCommands: [],
    scheduleDaemon
  };
}

export function formatPersonalServicePlan(plan: PersonalServicePlan): string {
  return [
    "Omega personal service plan",
    `  platform: ${plan.platform}`,
    `  label: ${plan.label}`,
    `  install path: ${plan.installPath}`,
    `  command: ${shellPreview([plan.command, ...plan.args])}`,
    Object.keys(plan.environment).length > 0 ? `  limits of this shell it keeps: ${Object.keys(plan.environment).join(", ")}` : undefined,
    plan.logPath ? `  stdout: ${plan.logPath}` : undefined,
    plan.errorLogPath ? `  stderr: ${plan.errorLogPath}` : undefined,
    plan.activateCommands.length ? `  activate: ${plan.activateCommands.map((command) => shellPreview([command.command, ...command.args])).join(" && ")}` : undefined,
    plan.deactivateCommands.length ? `  deactivate: ${plan.deactivateCommands.map((command) => shellPreview([command.command, ...command.args])).join(" && ")}` : undefined,
    `  schedule daemon: drains ${plan.scheduleDaemon.scheduledTaskStorePath} + durable-task due-run (${plan.scheduleDaemon.durableTaskSchedulesPath}) + hosted handoffs (${plan.scheduleDaemon.handoffStorePath})`,
    `  schedule heartbeat: ${plan.scheduleDaemon.heartbeatPath}`
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function serviceFlagEnabled(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function serviceSuperviseArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (SERVICE_BOOLEAN_FLAGS.has(arg)) {
      continue;
    }
    if (SERVICE_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

function servicePlatform(value: string | undefined, platform: NodeJS.Platform): PersonalServicePlatform {
  if (value === "launchd" || value === "systemd" || value === "windows-task") {
    return value;
  }
  if (value !== undefined) {
    throw new Error(`Unsupported personal service platform: ${value}`);
  }
  if (platform === "darwin") {
    return "launchd";
  }
  if (platform === "win32") {
    return "windows-task";
  }
  return "systemd";
}

function defaultLabel(platform: PersonalServicePlatform, serviceName: string): string {
  if (platform === "launchd") {
    return serviceName.includes(".") ? serviceName : `com.omega.${serviceName}`;
  }
  if (platform === "windows-task") {
    return serviceName.replace(/[^A-Za-z0-9_.-]+/g, "-");
  }
  return serviceName.endsWith(".service") ? serviceName : `${serviceName}.service`;
}

function servicePaths(
  platform: PersonalServicePlatform,
  input: {
    readonly homeDir: string;
    readonly serviceName: string;
    readonly label: string;
    readonly serviceDir?: string | undefined;
    readonly logDir?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  }
): { readonly installPath: string; readonly logPath?: string | undefined; readonly errorLogPath?: string | undefined } {
  if (platform === "launchd") {
    const serviceDir = input.serviceDir ?? path.join(input.homeDir, "Library", "LaunchAgents");
    const logDir = input.logDir ?? path.join(input.homeDir, "Library", "Logs", "Omega");
    return {
      installPath: path.join(serviceDir, `${input.label}.plist`),
      logPath: path.join(logDir, `${input.serviceName}.out.log`),
      errorLogPath: path.join(logDir, `${input.serviceName}.err.log`)
    };
  }
  if (platform === "systemd") {
    const serviceDir = input.serviceDir ?? path.join(input.homeDir, ".config", "systemd", "user");
    const logDir = input.logDir ?? path.join(input.homeDir, ".local", "state", "omega");
    return {
      installPath: path.join(serviceDir, input.label),
      logPath: path.join(logDir, `${input.serviceName}.out.log`),
      errorLogPath: path.join(logDir, `${input.serviceName}.err.log`)
    };
  }
  const appData = input.env?.APPDATA ?? path.join(input.homeDir, "AppData", "Roaming");
  const serviceDir = input.serviceDir ?? path.join(appData, "Omega");
  return {
    installPath: path.join(serviceDir, `${input.serviceName}.task.ps1`)
  };
}

function launchdPlist(input: {
  readonly environment: Readonly<Record<string, string>>;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly logPath?: string | undefined;
  readonly errorLogPath?: string | undefined;
  readonly env: ManagedServiceEnvironment;
}): string {
  const variables = Object.entries(input.environment).map(([name, value]) => `    <key>${name}</key>\n    <string>${xmlText(value)}</string>\n`).join("");
  const environment = variables === "" ? "" : `  <key>EnvironmentVariables</key>\n  <dict>\n${variables}  </dict>\n`;
  const programArguments = [input.command, ...input.args].map((item) => `    <string>${xmlText(item)}</string>`).join("\n");
  const environment = Object.entries(input.env).map(([name, value]) => `    <key>${xmlText(name)}</key>\n    <string>${xmlText(value)}</string>`).join("\n");
  const environmentBlock = environment.length === 0 ? "" : `  <key>EnvironmentVariables</key>\n  <dict>\n${environment}\n  </dict>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlText(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlText(input.workingDirectory)}</string>
${environment}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
${input.logPath ? `  <key>StandardOutPath</key>\n  <string>${xmlText(input.logPath)}</string>\n` : ""}${input.errorLogPath ? `  <key>StandardErrorPath</key>\n  <string>${xmlText(input.errorLogPath)}</string>\n` : ""}${environmentBlock}</dict>
</plist>
`;
}

function systemdUnit(input: {
  readonly environment: Readonly<Record<string, string>>;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly logPath?: string | undefined;
  readonly errorLogPath?: string | undefined;
  readonly env: ManagedServiceEnvironment;
}): string {
  const environment = Object.entries(input.env).map(([name, value]) => `Environment=${name}=${systemdQuote(value)}\n`).join("");
  return `[Unit]
Description=Omega personal agent (${input.label})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${systemdQuote(input.workingDirectory)}
${Object.entries(input.environment).map(([name, value]) => `Environment=${systemdSetting(name, value)}\n`).join("")}ExecStart=${[input.command, ...input.args].map(systemdQuote).join(" ")}
Restart=no
${environment}${input.logPath ? `StandardOutput=append:${input.logPath}\n` : ""}${input.errorLogPath ? `StandardError=append:${input.errorLogPath}\n` : ""}
[Install]
WantedBy=default.target
`;
}

function windowsTaskScript(input: {
  readonly environment: Readonly<Record<string, string>>;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly env: ManagedServiceEnvironment;
}): string {
  const settings = Object.entries(input.environment).map(([name, value]) => `$env:${name} = ${powerShellString(value)}; `).join("");
  // A task has no variables of its own, so PowerShell sets them and then starts the same command. In base64 no quote of a value or path is read twice.
  const [execute, argument] = settings === ""
    ? [input.command, input.args.map(windowsArg).join(" ")]
    : ["powershell.exe", `-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`${settings}& ${[input.command, ...input.args].map(powerShellString).join(" ")}; exit $LASTEXITCODE`, "utf16le").toString("base64")}`];
  const kept = settings === "" ? "" : `# Keeps the limits of the shell it was made in: ${Object.keys(input.environment).join(", ")}\n`;
  return `${kept}$ErrorActionPreference = 'Stop'
$Action = New-ScheduledTaskAction -Execute ${powerShellString(execute!)} -Argument ${powerShellString(argument!)} -WorkingDirectory ${powerShellString(input.workingDirectory)}
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -RestartCount 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName ${powerShellString(input.label)} -Action $Action -Trigger $Trigger -Settings $Settings -Description 'Omega personal agent supervisor' -Force
`;
}
function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function xmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function systemdQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

/** One assignment of Environment=, where systemd replaces `%` and reads escapes, also inside the quotes. */
function systemdSetting(name: string, value: string): string {
  const text = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
  return `"${name}=${text}"`;
}

function windowsArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

function powerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function shellPreview(parts: readonly string[]): string {
  return parts.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
