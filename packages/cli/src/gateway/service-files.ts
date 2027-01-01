/**
 * What `omega gateway service install` writes (pure): a start script, and the systemd user unit or launchd agent that runs
 * it. The script holds the bot's folder, its arguments and its variables, the bot token among them, so it is for the
 * account alone. The unit and the agent hold nothing but the script's path: other accounts may read those, and
 * `systemctl show` prints them.
 */

/** In each file this command writes. A file without it was written by somebody else: it is neither replaced nor removed. */
export const SERVICE_MARK = "Written by omega gateway service install";
export const SYSTEMD_UNIT = "omega-gateway.service";
export const LAUNCHD_LABEL = "com.omega.gateway";

/** `omega gateway` ends within 10 seconds of a SIGTERM (gateway-stop.ts). */
const STOP_SECONDS = 20;

/** One word for a POSIX shell. Everything between single quotes stands for itself, line ends too. */
export function shellWord(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

export interface StartScript {
  readonly folder: string;
  readonly command: readonly string[];
  readonly variables: Readonly<Record<string, string>>;
}

export function startScript({ folder, command, variables }: StartScript): string {
  return [
    "#!/bin/sh",
    `# ${SERVICE_MARK}. To change it, run that again.`,
    ...Object.entries(variables).map(([name, value]) => `export ${name}=${shellWord(value)}`),
    `cd ${shellWord(folder)} || exit 1`,
    `exec ${command.map(shellWord).join(" ")}`,
    "",
  ].join("\n");
}

/** One argument of ExecStart: systemd replaces `%` and `$` there, inside quotes as well. */
function systemdWord(text: string): string {
  const escaped = text
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", "$$$$");
  return `"${escaped}"`;
}

/** KillMode=mixed: only the bot gets the SIGTERM, so that a turn it still finishes keeps its tools and MCP servers. */
export function systemdUnit(script: string): string {
  return `# ${SERVICE_MARK}. To change it, run that again.
[Unit]
Description=Omega Telegram gateway

[Service]
ExecStart=/usr/bin/env -i /bin/sh ${systemdWord(script)}
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=${STOP_SECONDS}

[Install]
WantedBy=default.target
`;
}

function xmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function launchdAgent(script: string, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${SERVICE_MARK}. To change it, run that again. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key><array><string>/usr/bin/env</string><string>-i</string><string>/bin/sh</string><string>${xmlText(script)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ExitTimeOut</key><integer>${STOP_SECONDS}</integer>
  <key>StandardOutPath</key><string>${xmlText(log)}</string>
  <key>StandardErrorPath</key><string>${xmlText(log)}</string>
</dict>
</plist>
`;
}
