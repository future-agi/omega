import { describe, expect, it } from "vitest";
import { createPersonalServicePlan, formatPersonalServicePlan } from "./personal-service.js";

describe("personal service helpers", () => {
  it("persists only managed environment restrictions in launchd and systemd artifacts", () => {
    const options = { nodePath: "/usr/bin/node", cliPath: "/repo/cli.js", cwd: "/repo", homeDir: "/home/test", platform: "linux" as const, env: {
      OMEGA_MANAGED_SETTINGS_PATH: "/etc/omega/settings.json",
      OMEGA_MANAGED_POLICY_CACHE_PATH: "/etc/omega/policy.json",
      OMEGA_SHELL_CONFINEMENT: "required",
      OMEGA_LOCAL_ONLY: "1",
      OPENAI_API_KEY: "do-not-copy"
    }
    };
    const systemd = createPersonalServicePlan(["--platform", "systemd"], options);
    expect(systemd.content).toContain('Environment="OMEGA_LOCAL_ONLY=1"');
    expect(systemd.content).toContain('Environment="OMEGA_MANAGED_SETTINGS_PATH=/etc/omega/settings.json"');
    expect(systemd.content).not.toContain("OPENAI_API_KEY");
    const launchd = createPersonalServicePlan(["--platform", "launchd"], { ...options, platform: "darwin" as const });
    expect(launchd.content).toContain("<key>EnvironmentVariables</key>");
    expect(launchd.content).toContain("<key>OMEGA_SHELL_CONFINEMENT</key>");
    expect(launchd.content).not.toContain("OPENAI_API_KEY");
  });


  it("builds a launchd service artifact over personal supervise", () => {
    const plan = createPersonalServicePlan([
      "--platform",
      "launchd",
      "--name",
      "omega-personal",
      "--service-dir",
      "/tmp/agents",
      "--log-dir",
      "/tmp/logs",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787",
      "--activate"
    ], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "darwin"
    });

    expect(plan).toMatchObject({
      platform: "launchd",
      label: "com.omega.omega-personal",
      installPath: "/tmp/agents/com.omega.omega-personal.plist",
      logPath: "/tmp/logs/omega-personal.out.log",
      errorLogPath: "/tmp/logs/omega-personal.err.log"
    });
    expect(plan.args).toEqual([
      "/repo/packages/cli/dist/index.js",
      "personal",
      "supervise",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787"
    ]);
    expect(plan.content).toContain("<key>ProgramArguments</key>");
    expect(plan.content).toContain("<string>omega.agent.json</string>");
    expect(plan.activateCommands.map((command) => command.command)).toContain("launchctl");
    expect(formatPersonalServicePlan(plan)).toContain("activate:");
  });

  it("declares the schedule-daemon seam from the working directory (W2-08)", () => {
    const plan = createPersonalServicePlan(["--platform", "launchd"], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "darwin"
    });

    expect(plan.scheduleDaemon).toEqual({
      scheduledTaskStorePath: "/repo/.omega/scheduled-tasks.json",
      durableTaskSchedulesPath: "/repo/.omega/durable-task-schedules.json",
      handoffStorePath: "/repo/.omega/handoff-runs.json",
      heartbeatPath: "/repo/.omega/schedule-daemon-heartbeat.json"
    });
    const rendered = formatPersonalServicePlan(plan);
    expect(rendered).toContain("schedule daemon: drains /repo/.omega/scheduled-tasks.json + durable-task due-run");
    expect(rendered).toContain("schedule heartbeat: /repo/.omega/schedule-daemon-heartbeat.json");
  });

  it("builds a systemd user unit and strips service-only flags", () => {
    const plan = createPersonalServicePlan([
      "--platform",
      "systemd",
      "--name",
      "omega-personal",
      "--service-dir",
      "/tmp/systemd",
      "--dry-run",
      "--json",
      "--spec",
      "omega.agent.json",
      "--state",
      ".omega/personal-process.json"
    ], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "linux"
    });

    expect(plan.platform).toBe("systemd");
    expect(plan.installPath).toBe("/tmp/systemd/omega-personal.service");
    expect(plan.args).not.toContain("--dry-run");
    expect(plan.args).not.toContain("--json");
    expect(plan.content).toContain("ExecStart=/usr/bin/node");
    expect(plan.content).toContain("Restart=no");
    expect(plan.activateCommands).toEqual([
      { command: "systemctl", args: ["--user", "daemon-reload"] },
      { command: "systemctl", args: ["--user", "enable", "--now", "omega-personal.service"] }
    ]);
  });

  it("builds a Windows scheduled task registration script", () => {
    const plan = createPersonalServicePlan(["--platform", "windows-task", "--name", "Omega Personal", "--spec", "omega.agent.json"], {
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\omega\\packages\\cli\\dist\\index.js",
      cwd: "C:\\omega",
      homeDir: "C:\\Users\\test",
      platform: "win32",
      env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" }
    });

    expect(plan.platform).toBe("windows-task");
    expect(plan.label).toBe("Omega-Personal");
    expect(plan.installPath).toBe("C:\\Users\\test\\AppData\\Roaming/Omega/Omega Personal.task.ps1");
    expect(plan.content).toContain("Register-ScheduledTask");
    expect(plan.deactivateCommands[0]?.command).toBe("powershell.exe");
  });

  describe("the limits of the shell it is made in", () => {
    const limits = {
      OMEGA_MANAGED_SETTINGS_PATH: `/srv/it's "ours" & 100% <$HOME>\\rules.json`,
      OMEGA_MANAGED_POLICY_CACHE_PATH: "/srv/policy.json",
      OMEGA_SHELL_CONFINEMENT: "required",
      OMEGA_LOCAL_ONLY: "1"
    };
    const planFor = (platform: string, env: NodeJS.ProcessEnv) =>
      createPersonalServicePlan(["--platform", platform, "--spec", "it's mine.json"], {
        nodePath: "/usr/bin/node",
        cliPath: "/repo/dist/index.js",
        cwd: "/repo",
        homeDir: "/home/test",
        platform: "linux",
        env
      });
    const shell = { ...limits, OMEGA_ORCHESTRATION_SCRIPTS: "1", OPENAI_API_KEY: "key-of-a-provider" };

    it("stand in the systemd unit, as systemd reads them back", () => {
      const plan = planFor("systemd", shell);
      const read = Object.fromEntries(
        [...plan.content.matchAll(/^Environment="([A-Z_]+)=(.*)"$/gmu)].map(([, name, value]) => [
          name,
          value!.replace(/%%/g, "%").replace(/\\(.)/g, "$1")
        ])
      );
      expect(read).toEqual(limits);
      expect(plan.content).toContain("100%%");
      expect([...plan.content.matchAll(/^Environment=/gmu)]).toHaveLength(Object.keys(limits).length);
    });

    it("stand in the launchd agent", () => {
      const { content } = planFor("launchd", shell);
      const plain = (text: string) =>
        text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
      const dict = /<key>EnvironmentVariables<\/key>\n {2}<dict>\n([\s\S]*?) {2}<\/dict>/u.exec(content)?.[1] ?? "";
      const read = Object.fromEntries(
        [...dict.matchAll(/<key>(.+)<\/key>\n\s*<string>(.*)<\/string>/gu)].map(([, name, value]) => [name, plain(value!)])
      );
      expect(read).toEqual(limits);
      expect([...content.matchAll(/<key>EnvironmentVariables<\/key>/gu)]).toHaveLength(1);
    });

    it("are set by the Windows task before it starts the same command", () => {
      const { content } = planFor("windows-task", shell);
      expect(content).toContain(`# Keeps the limits of the shell it was made in: ${Object.keys(limits).join(", ")}`);
      expect(content).toContain("-Execute 'powershell.exe'");
      const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)'/u.exec(content)?.[1] ?? "";
      const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;
      expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(
        Object.entries(limits).map(([name, value]) => `$env:${name} = ${quoted(value)}; `).join("") +
          "& '/usr/bin/node' '/repo/dist/index.js' 'personal' 'supervise' '--spec' 'it''s mine.json'; exit $LASTEXITCODE"
      );
    });

    it("are named in the plan, and no other variable is kept", () => {
      for (const platform of ["systemd", "launchd", "windows-task"]) {
        const plan = planFor(platform, shell);
        expect(plan.environment).toEqual(limits);
        expect(formatPersonalServicePlan(plan)).toContain(`limits of this shell it keeps: ${Object.keys(limits).join(", ")}`);
        expect(plan.content).not.toMatch(/key-of-a-provider|ORCHESTRATION/u);
      }
    });

    it("change nothing where none is set", () => {
      for (const platform of ["systemd", "launchd", "windows-task"]) {
        const plan = planFor(platform, { OPENAI_API_KEY: "key-of-a-provider", OMEGA_SHELL_CONFINEMENT: "off" });
        expect(plan.environment).toEqual({});
        expect(plan.content).not.toMatch(/Environment|EncodedCommand|Keeps the limits/u);
        expect(formatPersonalServicePlan(plan)).not.toContain("limits of this shell");
      }
    });
  });
});
