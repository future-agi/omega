// `omega gateway service`: the files it writes, what it asks systemd and launchd for, and what it refuses. The programs are
// played here; nothing on this computer is started, and every file lies in a folder of the test.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { remoteChatRouteBlockReason } from "../chat/durable-turn.js";
import { UNNAMED_ENVIRONMENT } from "../chat/go-on-command.js";
import { managedSettingsCandidatePaths } from "../chat/managed-settings.js";
import { resolveChatShellConfinement } from "../chat/sandbox-policy.js";
import { RESTRICTING_VARIABLES } from "../restricting-environment.js";
import { runGatewayService } from "./service.js";
import { launchdAgent, systemdUnit } from "./service-files.js";
import type { Ran } from "./service-manager.js";

const TOKEN = "123456:it's-a-$TOKEN-with-`signs`";
const ALLOW = ["--allow", "42"];
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Answer = Partial<Ran> | undefined;

function world(
  platform: NodeJS.Platform = "linux",
  answer: (line: string) => Answer = () => undefined,
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega service $HOME 100% ")));
  roots.push(root);
  const home = path.join(root, "home");
  const bot = path.join(home, "my bot's folder");
  mkdirSync(bot, { recursive: true });
  // It prints what it was started with, as the bot would find it.
  const omega = path.join(root, "omega");
  const print =
    "console.log(JSON.stringify({ args: process.argv.slice(2), folder: process.cwd(), env: process.env }))";
  writeFileSync(omega, `#!/usr/bin/env node\n${print}\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    TELEGRAM_BOT_TOKEN: TOKEN,
    OPENAI_API_KEY: "key-of-a-provider",
  };
  const ran: string[] = [];
  let pid = 100;
  const isLinux = platform === "linux";
  const run = (command: string, args: readonly string[]): Ran => {
    const line = [command, ...args].join(" ");
    ran.push(line);
    const shown = isLinux
      ? `ActiveState=active\nSubState=running\nMainPID=${pid}\n`
      : `x = {\n\tstate = running\n\tpid = ${pid}\n}\n`;
    const isState = line.includes(" show ") || line.startsWith("launchctl print");
    return { status: 0, stdout: isState ? shown : "", stderr: "", ...answer(line) };
  };
  const service = async (args: readonly string[], more: { cwd?: string } = {}) => {
    let text = "";
    const io = {
      env,
      workspace: more.cwd ?? bot,
      stdout: {
        write: (value: string) => {
          text += value;
          return true;
        },
      },
    };
    const seams = { platform, uid: 501, run, sleep: async () => undefined, omega };
    const code = await runGatewayService(args, io, seams);
    expect(text, "no output names a secret").not.toMatch(/123456|key-of-a-provider/u);
    return { code, text };
  };
  const script = path.join(home, ".config", "omega-gateway", "start.sh");
  const unit = isLinux
    ? path.join(home, ".config", "systemd", "user", "omega-gateway.service")
    : path.join(home, "Library", "LaunchAgents", "com.omega.gateway.plist");
  return { home, bot, env, ran, service, script, unit, restarted: () => void (pid += 1) };
}

describe.skipIf(process.platform === "win32")("omega gateway service", () => {
  it("saves the folder, the options and the bot's variables, and starts nothing by itself", async () => {
    const { bot, env, ran, service, script, unit } = world();
    const args = [
      "install",
      ...ALLOW,
      "--backend",
      "echo",
      "--session",
      "it's $HOME",
      "--env",
      "OPENAI_API_KEY",
    ];
    const { code, text } = await service(args);
    expect([code, ran]).toEqual([0, []]);
    expect(text).toContain("it holds TELEGRAM_BOT_TOKEN, OPENAI_API_KEY)");
    expect(text).toContain("systemctl --user enable --now omega-gateway.service");
    expect(statSync(script).mode & 0o777).toBe(0o700);
    expect(statSync(path.dirname(script)).mode & 0o777).toBe(0o700);
    expect(readFileSync(unit, "utf8")).not.toMatch(/123456|key-of-a-provider|--allow/u);
    // Started with nothing of this shell, the bot finds all of it again.
    const started = JSON.parse(execFileSync("/bin/sh", [script], { env: {}, encoding: "utf8" }));
    expect(started.args).toEqual([
      "gateway",
      ...ALLOW,
      "--backend",
      "echo",
      "--session",
      "it's $HOME",
    ]);
    expect(started.folder).toBe(bot);
    expect(started.env).toMatchObject({
      HOME: env["HOME"],
      TELEGRAM_BOT_TOKEN: TOKEN,
      OPENAI_API_KEY: "key-of-a-provider",
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    });
  });

  it.each(["linux", "darwin"] as const)(
    "does not inherit an unlisted manager variable when the %s service starts",
    async (platform) => {
      const { env, service, script } = world(platform);
      env.OMEGA_LOCAL_ONLY = "1";
      expect((await service(["install", "--env", "OMEGA_LOCAL_ONLY", ...ALLOW])).code).toBe(0);
      const managerEnv = { OPENAI_API_KEY: "leaked-sentinel", AWS_SECRET_ACCESS_KEY: "leaked-aws" };
      const started = JSON.parse(
        execFileSync("/usr/bin/env", ["-i", "/bin/sh", script], {
          env: managerEnv,
          encoding: "utf8",
        }),
      );
      expect(started.env.OMEGA_LOCAL_ONLY).toBe("1");
      expect(started.env.OPENAI_API_KEY).toBeUndefined();
      expect(started.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    },
  );

  it("keeps a variable out of the script unless the bot reads it or it is named", async () => {
    const { service, script } = world();
    expect((await service(["install", ...ALLOW])).code).toBe(0);
    expect(readFileSync(script, "utf8")).not.toContain("OPENAI_API_KEY");
  });

  // Each variable with a value that limits: a path, or the word that turns something off.
  const LIMITS: Readonly<Record<string, string>> = {
    ...Object.fromEntries(
      Object.entries(RESTRICTING_VARIABLES).map(([name, limits]) => [
        name,
        limits("1") ? "1" : "off",
      ]),
    ),
    OMEGA_MANAGED_SETTINGS_PATH: "/srv/it's $HOME/rules 100%.json",
    OMEGA_MANAGED_POLICY_CACHE_PATH: "/srv/policy cache.json",
    OMEGA_SHELL_CONFINEMENT: "required",
    OMEGA_TRACE_EXPORT_MODE: "off",
  };

  it.each(["linux", "darwin"] as const)(
    "keeps every limit of the shell it was installed from, and names it: %s",
    async (platform) => {
      const { env, service, script } = world(platform);
      Object.assign(env, LIMITS);
      const { code, text } = await service(["install", ...ALLOW]);
      expect(code).toBe(0);
      const started = JSON.parse(execFileSync("/bin/sh", [script], { env: {}, encoding: "utf8" }));
      expect(started.env).toMatchObject(LIMITS);
      const named = /limits {5}as in this shell: (.+)/u.exec(text)?.[1]?.split(", ");
      expect(named?.sort()).toEqual(Object.keys(LIMITS).sort());
      // The bot reads them from there as the shell did.
      expect(managedSettingsCandidatePaths(started.env)).toEqual(
        expect.arrayContaining([
          LIMITS["OMEGA_MANAGED_SETTINGS_PATH"],
          LIMITS["OMEGA_MANAGED_POLICY_CACHE_PATH"],
        ]),
      );
      expect(resolveChatShellConfinement(started.env)).toBe("required");
      expect(remoteChatRouteBlockReason({ env: started.env })).toContain("local-only mode");
    },
  );

  it.each(Object.entries(LIMITS))("keeps %s when only that one is set", async (name, value) => {
    const { env, service, script } = world();
    env[name] = value;
    const { text } = await service(["install", ...ALLOW]);
    expect(text).toContain(`limits     as in this shell: ${name}\n`);
    const started = JSON.parse(execFileSync("/bin/sh", [script], { env: {}, encoding: "utf8" }));
    expect(started.env[name]).toBe(value);
  });

  it("carries a value that gives more rights only when it is named, and says nothing of limits then", async () => {
    const { env, service, script } = world();
    Object.assign(env, { OMEGA_SHELL_CONFINEMENT: " OFF ", OMEGA_ORCHESTRATION_SCRIPTS: "1" });
    expect((await service(["install", ...ALLOW])).text).not.toContain("as in this shell");
    expect(readFileSync(script, "utf8")).not.toMatch(/CONFINEMENT|ORCHESTRATION/u);
    await service(["install", "--env", "OMEGA_SHELL_CONFINEMENT", ...ALLOW]);
    expect(readFileSync(script, "utf8")).toContain("export OMEGA_SHELL_CONFINEMENT=' OFF '");
    // A word that Omega does not know closes, so it is a limit.
    env["OMEGA_SHELL_CONFINEMENT"] = "requried";
    await service(["install", ...ALLOW]);
    expect(readFileSync(script, "utf8")).toContain("export OMEGA_SHELL_CONFINEMENT='requried'");
  });

  it("knows each switch that a command to go on names because it turns something off", () => {
    const turnsOff = Object.entries(UNNAMED_ENVIRONMENT).filter(
      ([, isUnnamed]) => isUnnamed("1") && !isUnnamed("0"),
    );
    expect(turnsOff.length).toBeGreaterThan(3);
    for (const [name] of turnsOff)
      expect([
        name,
        RESTRICTING_VARIABLES[name]?.("0"),
        RESTRICTING_VARIABLES[name]?.("1"),
      ]).toEqual([name, true, false]);
  });

  it("--activate starts it anew with systemd, now and at each login, and says how to keep it when logged out", async () => {
    const { ran, service } = world("linux", (line) =>
      line.startsWith("loginctl") ? { stdout: "no\n" } : undefined,
    );
    const { code, text } = await service(["install", "--activate", ...ALLOW]);
    expect([code, ran.slice(0, 3)]).toEqual([
      0,
      [
        "systemctl --user daemon-reload",
        "systemctl --user enable omega-gateway.service",
        "systemctl --user restart omega-gateway.service",
      ],
    ]);
    expect(text).toContain("✓ running (process 100)");
    expect(text).toContain("loginctl enable-linger");
    expect(text).toContain("journalctl --user -u omega-gateway.service");
    const kept = world("linux", (line) => {
      if (line.startsWith("loginctl")) return { stdout: "yes\n" };
      return line.startsWith("journalctl") ? { status: 1 } : undefined;
    });
    const other = await kept.service(["install", "--activate", ...ALLOW]);
    expect(other.text).not.toContain("log out");
    expect(other.text).toContain("sudo journalctl _SYSTEMD_USER_UNIT=omega-gateway.service");
  });

  it("--activate waits for launchd to let go of the agent from before", async () => {
    let refusals = 2;
    const { ran, service, unit } = world("darwin", (line) =>
      line.startsWith("launchctl bootstrap") && refusals-- > 0
        ? { status: 5, stderr: "Bootstrap failed: 5: Input/output error" }
        : undefined,
    );
    const { code, text } = await service(["install", "--activate", ...ALLOW]);
    const bootstrap = `launchctl bootstrap gui/501 ${unit}`;
    expect([code, ran.slice(0, 5)]).toEqual([
      0,
      [
        "launchctl bootout gui/501/com.omega.gateway",
        "launchctl enable gui/501/com.omega.gateway",
        bootstrap,
        bootstrap,
        bootstrap,
      ],
    ]);
    expect(text).toContain("✓ running (process 100)");
  });

  it("says so when the service cannot be started, ends at once, or is started again and again", async () => {
    const noBus = world("linux", (line) =>
      line.includes("daemon-reload")
        ? { status: 1, stderr: "Failed to connect to bus: No medium found\n" }
        : undefined,
    );
    const failed = await noBus.service(["install", "--activate", ...ALLOW]);
    expect(failed.code).toBe(1);
    expect(failed.text).toContain(
      "not started: systemctl --user daemon-reload failed: Failed to connect to bus",
    );

    const ends = world("linux", (line) =>
      line.includes(" show ")
        ? { stdout: "ActiveState=activating\nSubState=auto-restart\nMainPID=0\n" }
        : undefined,
    );
    const ended = await ends.service(["install", "--activate", ...ALLOW]);
    expect(ended.code).toBe(1);
    expect(ended.text).toContain("does not stay up (activating, auto-restart)");
    expect(ended.text).toContain("journalctl --user -u omega-gateway.service");

    const loops = world("linux", (line) => {
      if (line.includes(" show ")) loops.restarted();
      return undefined;
    });
    expect((await loops.service(["install", "--activate", ...ALLOW])).text).toContain(
      "does not stay up",
    );
  });

  it("checks what omega gateway checks, and writes nothing then", async () => {
    const { home, bot, env, service, script, unit } = world();
    const refused: (readonly [readonly string[], string])[] = [
      [[], "pass --allow"],
      [["--allow", "bob"], "is not a Telegram user id"],
      [["--allow-all"], "--allow-all is refused"],
      [[...ALLOW, "--platform", "slack"], "is not served"],
      [[...ALLOW, "--env"], "--env takes the name"],
      [[...ALLOW, "--env", "OPENAI_API_KEY=key-of-a-provider"], "--env takes the name"],
      [[...ALLOW, "--env", "NOT_SET_HERE"], "NOT_SET_HERE: this variable is not set"],
    ];
    for (const [args, why] of refused) {
      const { code, text } = await service(["install", ...args]);
      expect([code, text]).toEqual([1, expect.stringContaining(why)]);
    }
    // The agent's tools read the bot's folder, and the script holds the token.
    symlinkSync(home, path.join(bot, "..", "..", "link"));
    for (const cwd of [home, path.join(home, "..", "link"), "/"])
      expect(await service(["install", ...ALLOW], { cwd })).toEqual({
        code: 1,
        text: expect.stringContaining("Make a folder for the bot"),
      });
    delete env["TELEGRAM_BOT_TOKEN"];
    expect((await service(["install", ...ALLOW])).text).toContain("set TELEGRAM_BOT_TOKEN");
    expect([existsSync(script), existsSync(unit)]).toEqual([false, false]);
  });

  it.each(["linux", "darwin"] as const)(
    "status tells what runs, by its exit code too: %s",
    async (platform) => {
      let answer: Answer;
      const { service } = world(platform, (line) =>
        line.includes(" show ") || line.startsWith("launchctl print") ? answer : undefined,
      );
      expect(await service(["status"])).toEqual({
        code: 1,
        text: expect.stringContaining("not installed"),
      });
      await service(["install", ...ALLOW]);
      expect(await service(["status"])).toEqual({
        code: 0,
        text: expect.stringContaining("running (process 100)"),
      });
      answer =
        platform === "linux"
          ? { stdout: "ActiveState=failed\nSubState=failed\nMainPID=0\n" }
          : { stdout: "x = {\n\tstate = spawn scheduled\n\tlast exit code = 1\n}\n" };
      expect(await service(["status"])).toEqual({
        code: 1,
        text: expect.stringContaining(platform === "linux" ? "failed, failed" : "last exit code 1"),
      });
      answer = { status: null, stdout: "" };
      expect((await service(["status"])).text).toContain("did not answer");
    },
  );

  it.each(["linux", "darwin"] as const)(
    "uninstall stops it first and removes both files: %s",
    async (platform) => {
      let isStuck = true;
      const { home, bot, ran, service, script, unit } = world(platform, (line) =>
        isStuck && /disable --now|bootout/u.test(line)
          ? { status: 1, stderr: "Access denied" }
          : undefined,
      );
      writeFileSync(path.join(bot, "kept"), "");
      await service(["install", ...ALLOW]);
      expect(await service(["uninstall"])).toEqual({
        code: 1,
        text: expect.stringContaining("Nothing was removed"),
      });
      expect(existsSync(script)).toBe(true);
      isStuck = false;
      const wants = path.join(path.dirname(unit), "default.target.wants");
      if (platform === "linux") {
        mkdirSync(wants);
        symlinkSync(unit, path.join(wants, "omega-gateway.service"));
      }
      expect((await service(["uninstall"])).code).toBe(0);
      expect(ran).toContain(
        platform === "linux"
          ? "systemctl --user disable --now omega-gateway.service"
          : "launchctl bootout gui/501/com.omega.gateway",
      );
      expect([unit, path.dirname(script)].filter((file) => existsSync(file))).toEqual([]);
      if (platform === "linux")
        expect(execFileSync("ls", ["-A", wants], { encoding: "utf8" })).toBe("");
      expect([existsSync(path.join(bot, "kept")), existsSync(home)]).toEqual([true, true]);
      expect(await service(["uninstall"])).toEqual({
        code: 0,
        text: expect.stringContaining("nothing to remove"),
      });
    },
  );

  it("neither replaces nor removes a unit or script that somebody wrote by hand", async () => {
    for (const which of ["unit", "script"] as const) {
      const made = world();
      mkdirSync(path.dirname(made[which]), { recursive: true });
      writeFileSync(made[which], "[Service]\nExecStart=/my/own\n");
      for (const args of [["install", ...ALLOW], ["uninstall"]]) {
        const { code, text } = await made.service(args);
        expect([code, text]).toEqual([
          1,
          expect.stringContaining("was not written by this command"),
        ]);
      }
      expect([readFileSync(made[which], "utf8"), made.ran]).toEqual([
        "[Service]\nExecStart=/my/own\n",
        [],
      ]);
    }
  });

  it("names the systems it is for on any other, and prints its usage", async () => {
    const { service } = world("win32");
    expect(await service(["install", ...ALLOW])).toEqual({
      code: 1,
      text: expect.stringContaining("only for Linux with systemd and for macOS"),
    });
    expect(await service(["--help"])).toEqual({
      code: 0,
      text: expect.stringContaining("--activate"),
    });
    expect((await service(["begin"])).code).toBe(2);
    expect((await service([])).code).toBe(2);
  });

  it("writes a path so that systemd and launchd read it back as it is", () => {
    const odd = String.raw`/home/someone/a "b" 100% $HOME \ <&>/start.sh`;
    expect(systemdUnit(odd)).toContain(
      String.raw`ExecStart=/usr/bin/env -i /bin/sh "/home/someone/a \"b\" 100%% $$HOME \\ <&>/start.sh"`,
    );
    expect(launchdAgent(odd, odd)).toContain(
      String.raw`<string>/home/someone/a "b" 100% $HOME \ &lt;&amp;&gt;/start.sh</string>`,
    );
  });
});
