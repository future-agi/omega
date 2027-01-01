/**
 * The two programs that keep `omega gateway` running, behind one face: systemd's user manager on Linux and launchd on
 * macOS. Both work without a terminal and without root.
 */
import { rmSync } from "node:fs";
import path from "node:path";
import { launchdAgent, LAUNCHD_LABEL, SYSTEMD_UNIT, systemdUnit } from "./service-files.js";

export interface Ran {
  /** Null when the program could not be started or was ended. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
export type Run = (command: string, args: readonly string[]) => Ran;

export interface ServiceState {
  readonly running: boolean;
  /** In the words of systemd or launchd, for a person. */
  readonly says: string;
  readonly pid?: number;
}

export interface ServiceManager {
  readonly name: string;
  /** The unit or the agent. */
  readonly file: string;
  /** Folders that must exist before the service starts. */
  readonly folders: readonly string[];
  content(script: string): string;
  /** Starts the service now and at each login, anew when it runs. The reason when that failed. */
  start(): Promise<string | undefined>;
  /** Stops it, and starts it no more. The reason when it still runs. */
  stop(): string | undefined;
  /** After the file is gone. */
  forget(): void;
  /** Undefined when that cannot be told. */
  state(): ServiceState | undefined;
  /** What a person types to start it, and to start it anew. */
  readonly startLine: string;
  readonly restartLine: string;
  /** What a person types to read what it printed. */
  logLine(): string;
  /** What keeps it from running while the person is logged out, with the way to change that. */
  loggedOut(): string | undefined;
}

export interface ServicePlace {
  readonly home: string;
  /** `~/.config`, or where the person moved it. */
  readonly config: string;
  readonly uid: number;
  readonly run: Run;
  readonly sleep: (ms: number) => Promise<void>;
  readonly quote: (words: readonly string[]) => string;
}

const reasonOf = (what: string, { status, stdout, stderr }: Ran): string => {
  const said = `${stderr}\n${stdout}`
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  return `${what} failed${said === undefined ? (status === null ? " (it did not start or did not end)" : ` (exit ${status})`) : `: ${said}`}`;
};

export function systemdManager({ config, uid, run, quote }: ServicePlace): ServiceManager {
  const user = (...args: string[]): Ran => run("systemctl", ["--user", ...args]);
  const state = (): ServiceState | undefined => {
    const shown = user("show", SYSTEMD_UNIT, "--property=ActiveState,SubState,MainPID");
    const found = new Map(
      shown.stdout.split("\n").map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)] as const;
      }),
    );
    const active = found.get("ActiveState");
    if (shown.status !== 0 || active === undefined) return undefined;
    const pid = Number(found.get("MainPID"));
    return {
      running: active === "active",
      says: `${active}, ${found.get("SubState") ?? "unknown"}`,
      ...(pid > 0 ? { pid } : {}),
    };
  };
  const file = path.join(config, "systemd", "user", SYSTEMD_UNIT);
  return {
    name: "systemd",
    file,
    folders: [],
    content: systemdUnit,
    async start() {
      // `enable --now` leaves a running service as it is, with the settings from before.
      for (const args of [["daemon-reload"], ["enable", SYSTEMD_UNIT], ["restart", SYSTEMD_UNIT]]) {
        const ran = user(...args);
        if (ran.status !== 0) return reasonOf(`systemctl --user ${args.join(" ")}`, ran);
      }
      return undefined;
    },
    stop() {
      const ran = user("disable", "--now", SYSTEMD_UNIT);
      if (ran.status === 0) return undefined;
      // No user manager runs, or it knows no such unit: then the service does not run either.
      const now = state();
      return now === undefined || now.says.startsWith("inactive") || now.says.startsWith("failed")
        ? undefined
        : reasonOf(`systemctl --user disable --now ${SYSTEMD_UNIT}`, ran);
    },
    forget() {
      // `disable` leaves this link behind when no user manager runs.
      const link = path.join(path.dirname(file), "default.target.wants", SYSTEMD_UNIT);
      rmSync(link, { force: true });
      user("daemon-reload");
      user("reset-failed", SYSTEMD_UNIT);
    },
    state,
    startLine: `systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_UNIT}`,
    restartLine: `systemctl --user restart ${SYSTEMD_UNIT}`,
    logLine() {
      // Accounts with a high number, as directory services and cloud logins give, have no journal of their own.
      const mine = run("journalctl", ["--user", "--quiet", "--lines=1", `--unit=${SYSTEMD_UNIT}`]);
      return mine.status === 0
        ? `journalctl --user -u ${SYSTEMD_UNIT} -f`
        : `sudo journalctl _SYSTEMD_USER_UNIT=${SYSTEMD_UNIT} -f`;
    },
    loggedOut() {
      const linger = run("loginctl", ["show-user", String(uid), "--property=Linger", "--value"]);
      return linger.status === 0 && linger.stdout.trim() === "yes"
        ? undefined
        : `It stops when you log out, and starts when you log in. To keep it running, also after a restart of the computer: ${quote(["loginctl", "enable-linger"])}`;
    },
  };
}

const BOOTSTRAP_TRIES = 10;
const BOOTSTRAP_WAIT_MS = 500;

export function launchdManager({ home, uid, run, sleep, quote }: ServicePlace): ServiceManager {
  const domain = `gui/${uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const file = path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const log = path.join(home, "Library", "Logs", "omega-gateway.log");
  const state = (): ServiceState | undefined => {
    const shown = run("launchctl", ["print", target]);
    if (shown.status === null) return undefined;
    if (shown.status !== 0) return { running: false, says: "not loaded" };
    const value = (name: string): string | undefined =>
      new RegExp(`^\\s*${name} = (.+)$`, "mu").exec(shown.stdout)?.[1];
    const pid = Number(value("pid"));
    const exit = value("last exit code");
    const says = value("state") ?? "unknown";
    return {
      running: says === "running",
      says: `${says}${exit === undefined || says === "running" ? "" : `, last exit code ${exit}`}`,
      ...(pid > 0 ? { pid } : {}),
    };
  };
  return {
    name: "launchd",
    file,
    folders: [path.dirname(log)],
    content: (script) => launchdAgent(script, log),
    async start() {
      run("launchctl", ["bootout", target]); // the one that runs with the settings from before, if there is one
      run("launchctl", ["enable", target]);
      // bootout answers before the old one is gone, and bootstrap refuses until then.
      for (let tries = 1; ; tries += 1) {
        const ran = run("launchctl", ["bootstrap", domain, file]);
        if (ran.status === 0) return undefined;
        if (tries === BOOTSTRAP_TRIES) return reasonOf(`launchctl bootstrap ${domain}`, ran);
        await sleep(BOOTSTRAP_WAIT_MS);
      }
    },
    stop() {
      const ran = run("launchctl", ["bootout", target]);
      return ran.status === 0 || state()?.running !== true
        ? undefined
        : reasonOf(`launchctl bootout ${target}`, ran);
    },
    forget() {},
    state,
    startLine: quote(["launchctl", "bootstrap", domain, file]),
    restartLine: `launchctl kickstart -k ${target}`,
    logLine: () => quote(["tail", "-f", log]),
    loggedOut: () => "It runs while you are logged in.",
  };
}
