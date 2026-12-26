/**
 * What comes after a sign-in at the terminal: Enter starts the chat, Esc is for later. Without it a third of the people who had signed in
 * never opened one. Only a command that somebody typed is followed by it, and only one that asked something itself, unlike
 * `omega login openai --key <key>`: a script that signs in would stand still here. The exit code is that of the command.
 */
import { readFileSync } from "node:fs";
import { ciEnvironment } from "./cli-headless-exit.js";
import { loadChatConfig } from "./chat/config.js";
import { chatRelaunchArgv } from "./chat/chat-relaunch.js";
import { vendorForBackend } from "./connect/vendor-metadata.js";
import { isLocalServerVendor } from "./connect/local-server-probe.js";
import { regExpTest } from "./own-fields.js";
import { spawn, spawnSync } from "./own-programs.js";
import { type ListTerminal, terminalKeys } from "./setup-list.js";

/** What was typed or pasted before the question stood there is no answer to it: the end of a pasted key is an Enter too. */
const NO_ANSWER_BEFORE_MS = 300;
/** These flags answer what a sign-in asks, as a script does, and `--json` is read by a program. */
const NOBODY_ANSWERS = ["--yes", "--accept-subscription-terms", "--json"];
/**
 * A shell at its prompt. One that reads a script has the file among its words, `sh -c` the command. An editor's terminal names a file of
 * settings: `bash --init-file <file>`.
 */
const AT_A_PROMPT =
  /^-?(?:\S*\/)?(?:(?:ba|z|da|a|k|mk|c|tc|fi)?sh|nu)(?: (?:--(?:init-file|rcfile|init-command) \S.*?(?= -|$)|[-+]\S+))*$/u;
/** What leads the group in place of Omega and starts nothing else: `npx @future-agi/omega`, and Omega itself behind a proxy (bin/launcher-proxy.mjs). */
const STARTS_ONLY_OMEGA = /^(?:omega-launcher$|npm exec (?:\S*\/)?omega(?:@\S*)?(?: |$))/u;

/** Called with what a person can chat with now, when this very command asked for it. */
export type OnConnected = (backend: string | undefined) => void;

/** One process as the system tells it. `front` is the process group in front at its terminal. */
export interface ProcessRow {
  readonly parent: number;
  readonly group: number;
  readonly front: number;
  /** The program with its words, one space between them. */
  readonly command: string;
}

function processRow(pid: number): ProcessRow {
  if (process.platform === "linux") {
    // `pid (name) state parent group session tty front …`: the name can hold anything, also `)`.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const [, parent, group, , , front] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    return { parent: Number(parent), group: Number(group), front: Number(front), command };
  }
  const columns = ["-ww", "-o", "ppid=,pgid=,tpgid=,command=", "-p", String(pid)];
  const { stdout } = spawnSync("ps", columns, { encoding: "utf8", timeout: 2_000 });
  const [, parent, group, front, command] = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)/u.exec(stdout)!;
  return {
    parent: Number(parent),
    group: Number(group),
    front: Number(front),
    command: command!.trim(),
  };
}

/**
 * Whether somebody typed this command at the prompt of a shell: the shell gives it a process group of its own, in front. Everything else
 * counts as a program that waits for the end: a script, `npm run`, a program that writes to a terminal of its own as expect does, and
 * whatever the system does not tell.
 */
export function isTypedCommand(
  pid: number,
  read: (pid: number) => ProcessRow = processRow,
): boolean {
  try {
    const { group, front } = read(pid);
    if (group !== front) return false;
    const leader = read(group);
    if (group !== pid && !regExpTest(STARTS_ONLY_OMEGA, leader.command)) return false;
    return regExpTest(AT_A_PROMPT, read(leader.parent).command);
  } catch {
    return false;
  }
}

function isPersonHere(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return (
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    env.TERM !== "dumb" &&
    !ciEnvironment(env) &&
    !NOBODY_ANSWERS.some((flag) => args.includes(flag)) &&
    process.platform !== "win32" && // it does not tell who started a command
    isTypedCommand(process.pid)
  );
}

/** True for Enter, false for Esc and for everything that ends a program. Other keys are no answer. */
export async function enterStarts(terminal: ListTerminal): Promise<boolean> {
  const { input, output } = terminal;
  const wasRaw = input.isRaw === true;
  input.setRawMode?.(true);
  input.resume();
  const since = performance.now();
  let hear: (read: Buffer | string) => void = () => undefined;
  let end: () => void = () => undefined;
  try {
    return await new Promise<boolean>((resolve) => {
      hear = (read) => {
        if (performance.now() - since < NO_ANSWER_BEFORE_MS) return;
        for (const { kind } of terminalKeys(String(read))) {
          if (kind === "enter") return resolve(true);
          if (kind === "back" || kind === "stop") return resolve(false);
        }
      };
      end = () => resolve(false);
      input.on("data", hear);
      input.on("end", end);
      input.on("error", end);
    });
  } finally {
    input.removeListener("data", hear);
    input.removeListener("end", end);
    input.removeListener("error", end);
    if (!wasRaw) input.setRawMode?.(false);
    input.pause();
    output.write("\n");
  }
}

/** The arguments of the chat that answers with what was just connected: another provider can be the one of every chat. */
export function chatArgsFor(
  backend: string | undefined,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  if (backend === undefined) return [];
  const saved = loadChatConfig(workspaceRoot, env).backend;
  const nameOf = (name: string): string => vendorForBackend(name) ?? name;
  return saved !== undefined && nameOf(saved) === nameOf(backend) ? [] : ["--backend", backend];
}

/** Runs the chat with this terminal until it ends. */
async function runChat(args: readonly string[]): Promise<void> {
  const chat = chatRelaunchArgv({ args, cwd: process.cwd() });
  const ignore = (): void => undefined; // Ctrl+C belongs to the chat
  process.on("SIGINT", ignore);
  try {
    await new Promise<void>((resolve) => {
      const child = spawn(chat.command, [...chat.args], { stdio: "inherit" });
      child.on("error", (error: Error) => {
        process.stderr.write(
          `The chat could not start: ${error.message}. Type omega to start it.\n`,
        );
        resolve();
      });
      child.on("close", () => resolve());
    });
  } finally {
    process.removeListener("SIGINT", ignore);
  }
}

/**
 * Runs `command`, a sign-in, and offers the chat when it has connected something for a person. `command` gets `undefined` where nobody is
 * asked afterwards.
 */
export async function thenChat(
  args: readonly string[],
  command: (onConnected: OnConnected | undefined) => Promise<number>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (!isPersonHere(args, env)) return await command(undefined);
  const connected: { readonly backend: string | undefined }[] = [];
  const code = await command((backend) => connected.push({ backend }));
  const last = connected.at(-1);
  if (code !== 0 || last === undefined) return code;
  const isServer = last.backend !== undefined && isLocalServerVendor(last.backend);
  process.stdout.write(
    `\n${isServer ? "Ready." : "Signed in."} Enter starts the chat, Esc is for later.\n`,
  );
  if (await enterStarts({ input: process.stdin, output: process.stdout }))
    await runChat(chatArgsFor(last.backend, process.cwd(), env));
  else process.stdout.write("Type omega when you want to start.\n");
  return code;
}
