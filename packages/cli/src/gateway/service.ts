/**
 * `omega gateway service <install|status|uninstall>`: keep the Telegram bot running without a terminal, as a systemd user
 * unit on Linux or a launchd agent on macOS. It asks nothing, so a script can run it.
 *
 * `install` takes the arguments of `omega gateway` and checks them as that does. It saves them with the folder it was run
 * in, the variables the bot needs and those that limit it, because a service starts with none of the person's shell
 * (service-files.ts).
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { currentProcessCommand } from "@omega/studio";
import type { ChatCommandIo } from "../chat/types.js";
import { writeOut } from "../chat/utils.js";
import { maskEchoedSpan } from "../environment-variable-name.js";
import { spawnSync } from "../own-programs.js";
import { restrictingVariables } from "../restricting-environment.js";
import { newStartCommand } from "../update/new-start.js";
import { commandLine, visibleText } from "../update/registry-rollback.js";
import { detectInstallMethod } from "../update/update-command.js";
import { parseGatewayConfig } from "./gateway-config.js";
import { SERVICE_MARK, startScript } from "./service-files.js";
import {
  launchdManager,
  type Run,
  type ServiceManager,
  type ServiceState,
  systemdManager,
} from "./service-manager.js";

const USAGE = `omega gateway service — keep the Telegram bot running in the background (Linux with systemd, macOS).

  omega gateway service install [--activate] [--env <NAME>] --allow <userId> [any other option of omega gateway]
  omega gateway service status       does it run? Exits 0 when it does, else 1
  omega gateway service uninstall    stop it and remove its files; the bot's conversations stay

  install saves the options and this folder, and the bot works in this folder. It also saves what limits Omega in this
  shell, such as your company's rules, the confinement of commands and OMEGA_LOCAL_ONLY, and names it.
  --activate     also start it, now and at each login; run it again to change or restart the service
  --env <NAME>   save this variable too, such as the key of a model provider (repeat for more)
`;

/** The variables a bot started here would read, saved when they are set. Any other one is named with --env. */
const SAVED = [
  "PATH",
  "HOME",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USERS",
  "OMEGA_HOME",
  "OMEGA_PROFILE",
  "OMEGA_MODEL",
  "OMEGA_MODEL_BASE_URL",
  "OMEGA_MODEL_API_KEY",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
];
/** They are the same for every program of the account, so they are saved without a word. */
const NOT_NAMED = new Set(["PATH", "HOME"]);

/** A bot that refuses to start ends within seconds. */
const SETTLE_MS = 6_000;
const SETTLE_STEP_MS = 500;

/** For tests: this computer, unless they say otherwise. */
export interface ServiceSeams {
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly run?: Run;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The program a start of `omega` runs. */
  readonly omega?: string;
}

interface Place {
  readonly script: string;
  readonly manager: ServiceManager;
  readonly sleep: (ms: number) => Promise<void>;
}

const runProgram: Run = (command, args) => {
  // systemctl finds the user manager through this one, which cron and `sudo -u` leave out.
  const XDG_RUNTIME_DIR = process.env["XDG_RUNTIME_DIR"] || `/run/user/${process.getuid?.()}`;
  const env = { ...process.env, XDG_RUNTIME_DIR };
  const ran = spawnSync(command, [...args], { encoding: "utf8", timeout: 60_000, env });
  return {
    status: ran.status,
    stdout: ran.stdout ?? "",
    stderr: ran.stderr || (ran.error?.message ?? ""),
  };
};

export async function runGatewayService(
  args: readonly string[],
  io: ChatCommandIo = {},
  seams: ServiceSeams = {},
): Promise<number> {
  const [action, ...rest] = args;
  if (args.includes("--help") || args.includes("-h")) {
    writeOut(io, USAGE);
    return 0;
  }
  if (action !== "install" && action !== "status" && action !== "uninstall") {
    writeOut(io, USAGE);
    return 2;
  }
  const env = io.env ?? process.env;
  const say = (line: string): void => writeOut(io, `${line}\n`);
  const refuse = (reason: string): number => {
    say(`omega gateway service — ${reason}`);
    return 1;
  };
  const place = placeOf(env, seams);
  if (place === undefined)
    return refuse(
      "only for Linux with systemd and for macOS. Elsewhere, start `omega gateway` with the program that starts your services.",
    );
  if (action === "install") return await install(rest, place, { env, io, say, refuse, seams });
  if (rest.length > 0) return refuse(`${action} takes no options.`);
  return action === "status" ? status(place, say) : uninstall(place, say, refuse);
}

function placeOf(env: NodeJS.ProcessEnv, seams: ServiceSeams): Place | undefined {
  const platform = seams.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") return undefined;
  const home = path.resolve(env["HOME"]?.trim() || homedir());
  const named = env["XDG_CONFIG_HOME"]?.trim();
  const config = named !== undefined && path.isAbsolute(named) ? named : path.join(home, ".config");
  const sleep =
    seams.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const make = platform === "linux" ? systemdManager : launchdManager;
  return {
    script: path.join(config, "omega-gateway", "start.sh"),
    manager: make({
      home,
      config,
      uid: seams.uid ?? process.getuid?.() ?? 0,
      run: seams.run ?? runProgram,
      sleep,
      quote: (words) => commandLine(words, "linux"),
    }),
    sleep,
  };
}

interface Asked {
  readonly env: NodeJS.ProcessEnv;
  readonly io: ChatCommandIo;
  readonly say: (line: string) => void;
  readonly refuse: (reason: string) => number;
  readonly seams: ServiceSeams;
}

async function install(args: readonly string[], place: Place, asked: Asked): Promise<number> {
  const { env, io, say, refuse, seams } = asked;
  const { script, manager } = place;
  const read = readOptions(args, env);
  if (typeof read === "string") return refuse(read);
  const { activate, botArgs, names } = read;
  const config = parseGatewayConfig(botArgs, env);
  const problems = [
    ...config.errors,
    ...(config.allowAll ? ["--allow-all is refused: name each user with --allow <id>."] : []),
  ];
  if (problems.length > 0) {
    say("omega gateway service — nothing was installed:");
    for (const problem of problems) say(`  ✗ ${maskEchoedSpan(problem)}`);
    return 1;
  }
  const folder = realpathSync(io.workspace ?? process.cwd());
  // The script holds the bot token, and the agent's tools can read everything in the bot's folder.
  if (isInside(folder, script))
    return refuse(
      `the bot works in the folder this is run in, and ${visibleText(folder)} also holds the file with your bot token. Make a folder for the bot and run this there: mkdir -p ~/omega-bot && cd ~/omega-bot`,
    );
  for (const file of [script, manager.file])
    if (existsSync(file) && !isOurs(file))
      return refuse(
        `${visibleText(file)} is there and was not written by this command, so nothing was changed. Move it away first.`,
      );
  const limits = restrictingVariables(env);
  const variables = variablesFor(env, limits, names);
  const omega = seams.omega ?? newStartCommand(detectInstallMethod());
  if (omega === undefined || !existsSync(omega))
    return refuse("could not tell which program `omega` runs.");
  try {
    for (const dir of manager.folders) mkdirSync(dir, { recursive: true });
    const command = [...startWords(omega), "gateway", ...botArgs];
    writeWhole(script, startScript({ folder, command, variables }), 0o700);
    writeWhole(manager.file, manager.content(script), 0o644);
  } catch (error) {
    return refuse(`could not write its files: ${visibleText((error as Error).message)}`);
  }
  const saved = Object.keys(variables).filter((name) => !NOT_NAMED.has(name));
  say(`omega gateway service — installed for ${manager.name}.`);
  say(`  works in   ${visibleText(folder)}`);
  say(`  service    ${visibleText(manager.file)}`);
  say(`  starts     ${visibleText(script)} (only you can read it; it holds ${saved.join(", ")})`);
  if (Object.keys(limits).length > 0)
    say(`  limits     as in this shell: ${Object.keys(limits).join(", ")}`);
  say("  The bot gets no other variable of this shell. To add one: --env <NAME>");
  if (!activate) {
    say(`  Not started. To start it, now and at each login: ${manager.startLine}`);
    return 0;
  }
  const failed = await manager.start();
  if (failed !== undefined) {
    say(`  ✗ not started: ${visibleText(failed)}`);
    say(`  The files stay. To try again: ${manager.startLine}`);
    return 1;
  }
  const state = await settled(place);
  if (state?.running !== true) {
    say(`  ✗ it was started and does not stay up (${state?.says ?? "state unknown"}).`);
    say(`  To see why: ${manager.logLine()}`);
    return 1;
  }
  sayRunning(manager, state, say);
  return 0;
}

interface Options {
  readonly activate: boolean;
  readonly names: readonly string[];
  /** What is left is for `omega gateway`. */
  readonly botArgs: readonly string[];
}

/** The options of `install`, or why they cannot be used. */
function readOptions(args: readonly string[], env: NodeJS.ProcessEnv): Options | string {
  const botArgs: string[] = [];
  const names: string[] = [];
  let activate = false;
  const words = args[Symbol.iterator]();
  for (const arg of words) {
    if (arg === "--activate") activate = true;
    else if (arg === "--env") {
      const { value: name } = words.next();
      // Someone may write NAME=value here: the value must not be printed.
      if (name === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
        return "--env takes the name of a variable that is set in this shell, without its value.";
      if (env[name] === undefined) return `--env ${name}: this variable is not set in this shell.`;
      names.push(name);
    } else botArgs.push(arg);
  }
  return { activate, names, botArgs };
}

function variablesFor(
  env: NodeJS.ProcessEnv,
  limits: Readonly<Record<string, string>>,
  names: readonly string[],
): Readonly<Record<string, string>> {
  // Omega and what it starts look for `node` on PATH, and a service's own PATH seldom has it.
  const node = path.dirname(currentProcessCommand([]).command);
  const variables: Record<string, string> = { ...limits };
  for (const name of new Set([...SAVED, ...names])) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "") variables[name] = value;
  }
  return { ...variables, PATH: `${node}${path.delimiter}${env["PATH"] || "/usr/bin:/bin"}` };
}

/** How the script starts `omega`: the command itself, or with Node when it is a plain JavaScript file. */
function startWords(omega: string): readonly string[] {
  const canRun = (statSync(omega).mode & 0o111) !== 0;
  return canRun ? [omega] : [currentProcessCommand([]).command, omega];
}

function isInside(folder: string, file: string): boolean {
  let dir = path.dirname(file);
  while (!existsSync(dir)) dir = path.dirname(dir);
  const real = path.join(realpathSync(dir), path.relative(dir, file));
  const from = path.relative(folder, real);
  return from !== ".." && !from.startsWith(`..${path.sep}`);
}

function isOurs(file: string): boolean {
  try {
    return readFileSync(file, "utf8").includes(SERVICE_MARK);
  } catch {
    return false;
  }
}

/** Written beside its place and moved there, so that a start in this moment finds a whole file, and never one others can read. */
function writeWhole(file: string, text: string, mode: number): void {
  mkdirSync(path.dirname(file), { recursive: true, ...(mode === 0o700 ? { mode } : {}) });
  const next = `${file}.${process.pid}`;
  try {
    rmSync(next, { force: true });
    writeFileSync(next, text, { mode, flag: "wx" });
    chmodSync(next, mode);
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
}

/** The state after the time in which a bot that cannot start ends. */
async function settled({ manager, sleep }: Place): Promise<ServiceState | undefined> {
  let state = manager.state();
  for (let waited = 0; waited < SETTLE_MS; waited += SETTLE_STEP_MS) {
    await sleep(SETTLE_STEP_MS);
    const before = state;
    state = manager.state();
    // Another process id: it ended, and was started again.
    if (before?.running === true && (state?.running !== true || state.pid !== before.pid))
      return { says: "it ended", ...state, running: false };
  }
  return state;
}

function sayRunning(
  manager: ServiceManager,
  state: ServiceState,
  say: (line: string) => void,
): void {
  say(`  ✓ running${state.pid === undefined ? "" : ` (process ${state.pid})`}`);
  say(`  what it prints: ${manager.logLine()}`);
  say(`  after omega update, start it anew: ${manager.restartLine}`);
  const loggedOut = manager.loggedOut();
  if (loggedOut !== undefined) say(`  ${loggedOut}`);
}

function status({ manager }: Place, say: (line: string) => void): number {
  if (!existsSync(manager.file)) {
    say(
      "omega gateway service — not installed. To install it: omega gateway service install --help",
    );
    return 1;
  }
  const state = manager.state();
  say(`omega gateway service — ${visibleText(manager.file)}`);
  if (state?.running === true) {
    sayRunning(manager, state, say);
    return 0;
  }
  say(
    state === undefined
      ? `  ✗ ${manager.name} did not answer, so it is not known whether the service runs.`
      : `  ✗ not running (${state.says})`,
  );
  say(`  to start it: ${manager.startLine}`);
  say(`  what it printed: ${manager.logLine()}`);
  return 1;
}

function uninstall(
  { script, manager }: Place,
  say: (line: string) => void,
  refuse: (reason: string) => number,
): number {
  const files = [manager.file, script].filter((file) => existsSync(file));
  if (files.length === 0) {
    say("omega gateway service — not installed, so there is nothing to remove.");
    return 0;
  }
  const foreign = files.find((file) => !isOurs(file));
  if (foreign !== undefined)
    return refuse(
      `${visibleText(foreign)} was not written by this command, so nothing was stopped or removed.`,
    );
  const running = manager.stop();
  if (running !== undefined) return refuse(`${visibleText(running)}. Nothing was removed.`);
  try {
    for (const file of files) rmSync(file, { force: true });
  } catch (error) {
    return refuse(`stopped, but not removed: ${visibleText((error as Error).message)}`);
  }
  manager.forget();
  try {
    rmdirSync(path.dirname(script));
  } catch {
    // the person keeps something else there
  }
  say("omega gateway service — stopped and removed. The bot's conversations stay in its folder.");
  return 0;
}
