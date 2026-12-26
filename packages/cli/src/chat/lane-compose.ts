import { realpathSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { execFile } from "../own-programs.js";
import type { BackgroundExecutionReceipt } from "./background-execution-receipt.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { createLaneEnvironment } from "./lane-environment.js";
import { resolveChatSecretEnvNames } from "./sandbox-policy.js";
import { CHAT_OWN_SHELL_TOOL_NAMES } from "./sandbox-start-line.js";
import { printableLine } from "./terminal-text-sanitizer.js";

/**
 * Stops the Docker Compose containers a background lane started, before its checkout is deleted.
 *
 * Every lane runs with its own `COMPOSE_PROJECT_NAME`, and Compose writes that name and the folder it was
 * started in on each container as labels. Docker is asked for exactly those two, so it does not matter how the
 * lane started the containers (a script, a Makefile), and a container of any other project is never touched.
 */

const PROJECT_LABEL = "com.docker.compose.project";
const FOLDER_LABEL = "com.docker.compose.project.working_dir";
const LIST_TIMEOUT_MS = 5_000;
/** Docker gives a container 10 seconds to end by itself before it kills it. */
const STOP_TIMEOUT_MS = 15_000;
/** The variables that choose which Docker the client talks to. */
const DOCKER_CLIENT_VARIABLES = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
] as const;

export interface StopLaneComposeInput {
  readonly taskId: string;
  /** The lane's `COMPOSE_PROJECT_NAME`. */
  readonly project: string;
  readonly checkout: string;
  readonly env: NodeJS.ProcessEnv;
  /** The most time Docker gets in all. */
  readonly withinMs?: number;
  readonly say: (text: string) => void;
}

/** Answers whether Docker was there to ask: then time has gone by, and what is in the checkout can have changed. */
export async function stopLaneCompose(input: StopLaneComposeInput): Promise<boolean> {
  const asked = Date.now();
  const until = asked + (input.withinMs ?? LIST_TIMEOUT_MS + STOP_TIMEOUT_MS);
  const timeLeft = (most: number): number => Math.max(1, Math.min(most, until - Date.now()));
  const listArgs = [
    "ps",
    "--filter",
    `label=${PROJECT_LABEL}=${input.project}`,
    "--format",
    `{{.ID}}\t{{.Label "${FOLDER_LABEL}"}}`,
  ];
  const answers = await Promise.all(
    dockerEnvironments(input.env).map(async (env) => ({
      env,
      ...(await runDocker(listArgs, env, timeLeft(LIST_TIMEOUT_MS), true)),
    })),
  );
  // No Docker runs on this machine, so no container does. It says so at once, unless it hangs.
  if (answers.every((answer) => answer.missing)) return Date.now() - asked > 250;
  const answered = answers.filter((answer) => answer.error === undefined);
  if (answered.length === 0) {
    input.say(
      `\n  Could not check whether ${input.taskId} left Docker Compose containers running: ${answers.find((answer) => !answer.missing)?.error}\n  If it did, stop them with:\n    docker compose -p ${input.project} stop\n`,
    );
    return true;
  }
  const own = new Map<string, NodeJS.ProcessEnv>();
  const elsewhere = new Set<string>();
  for (const { env, stdout } of answered) {
    for (const line of stdout.split(/\r?\n/u)) {
      const [id, folder] = line.split("\t");
      if (id === undefined || id === "" || folder === undefined) continue;
      if (isInsideCheckout(input.checkout, folder)) own.set(id, own.get(id) ?? env);
      else elsewhere.add(id);
    }
  }
  if (elsewhere.size > 0) {
    input.say(
      `\n  Left running: ${containers(elsewhere.size)} that ${input.taskId} started from a folder outside its worktree. Stop with:\n    docker compose -p ${input.project} stop\n`,
    );
  }
  if (own.size === 0) return true;
  input.say(
    `\n  Stopping ${containers(own.size)} that ${input.taskId} started. Stopped containers are kept. Remove them with:\n    docker compose -p ${input.project} down\n`,
  );
  const stops = await Promise.all(
    [...new Set(own.values())].map((env) =>
      runDocker(
        ["stop", ...[...own].filter(([, from]) => from === env).map(([id]) => id)],
        env,
        timeLeft(STOP_TIMEOUT_MS),
        false,
      ),
    ),
  );
  const failed = stops.find((stop) => stop.error !== undefined);
  if (failed !== undefined) {
    input.say(
      `\n  The Docker Compose containers of ${input.taskId} may still be running: ${failed.error}\n  Check with:\n    docker compose -p ${input.project} ps\n`,
    );
  }
  return true;
}

/** Whether a lane's receipt leaves room for a shell command: one it lists, or one it could not list. */
export function laneMayHaveRunCommands(receipt: BackgroundExecutionReceipt | undefined): boolean {
  if (receipt === undefined) return true;
  return (receipt.attempts ?? [receipt]).some(
    (attempt) =>
      !attempt.settled ||
      attempt.truncatedResults > 0 ||
      attempt.tools.some((tool) => CHAT_OWN_SHELL_TOOL_NAMES.includes(tool.name)),
  );
}

/** The time Docker gets while the chat is closing. */
export const QUIT_DOCKER_MS = 1_000;
/** The time Docker gets when a chat starts and finds an old checkout. */
export const SWEEP_DOCKER_MS = 2_000;

export type LaneWithContainers = Pick<ChatBackgroundTask, "id" | "bestOf" | "executionReceipt">;

export interface LaneContainerStopOptions {
  /** The most time Docker gets. */
  readonly withinMs?: number;
  /** Set when the lane's run was just stopped: how long to wait for it to end first. */
  readonly stoppingRun?: { readonly run: Promise<void>; readonly waitMs: number };
  /** The chat the lane belongs to, when it is not this one. */
  readonly earlierChat?: { readonly id: string; readonly lanes: readonly LaneWithContainers[] };
}

export interface LaneContainers {
  /** A lane starts to run, for the first time or in the checkout it has already. */
  readonly starts: (lane: LaneWithContainers, hasCheckout: boolean) => void;
  /** Called before each command the lane runs. */
  readonly ranCommand: (id: string) => void;
  /** Stops them. Answers whether Docker was asked, and so whether time went by. Only for a checkout that goes. */
  readonly stop: (
    lane: LaneWithContainers,
    checkout: string,
    options?: LaneContainerStopOptions,
  ) => Promise<boolean>;
}

/** What one chat knows about the containers of its background lanes. */
export function createLaneContainers(chat: {
  readonly sessionId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly lanes: readonly LaneWithContainers[];
  readonly sleep: (ms: number) => Promise<void>;
  readonly say: (text: string) => void;
  /** Whether another open window has the checkout: its containers are at work there. */
  readonly mustStay: (checkout: string) => Promise<boolean>;
}): LaneContainers {
  // Whether a lane may have containers that nobody has stopped yet. Lanes of an earlier chat are not in here: their receipt answers.
  const ranCommands = new Map<string, boolean>();
  const mayHaveRun = (lane: LaneWithContainers, sessionId: string): boolean =>
    (sessionId === chat.sessionId ? ranCommands.get(lane.id) : undefined) ??
    // A best-of group runs nothing itself until it is continued.
    ((lane.bestOf?.role !== "group" || lane.executionReceipt !== undefined) &&
      laneMayHaveRunCommands(lane.executionReceipt));
  return {
    starts(lane, hasCheckout) {
      ranCommands.set(lane.id, hasCheckout && mayHaveRun(lane, chat.sessionId));
    },
    ranCommand(id) {
      ranCommands.set(id, true);
    },
    async stop(lane, checkout, options = {}) {
      const sessionId = options.earlierChat?.id ?? chat.sessionId;
      const isOwn = sessionId === chat.sessionId;
      // A best-of group holds the checkout of its winning attempt, whose containers carry the attempt's name.
      const winner =
        lane.bestOf?.role !== "group"
          ? undefined
          : (options.earlierChat?.lanes ?? chat.lanes).find(
              ({ id }) => id === lane.bestOf?.winnerId,
            );
      const asked = [lane, ...(winner !== undefined ? [winner] : [])].filter((one) =>
        mayHaveRun(one, sessionId),
      );
      if (asked.length === 0 || (await chat.mustStay(checkout))) return false;
      if (options.stoppingRun !== undefined) {
        // The command that is being stopped may still be starting containers.
        await Promise.race([
          options.stoppingRun.run.catch(() => undefined),
          chat.sleep(options.stoppingRun.waitMs),
        ]);
      }
      const stopped = await Promise.all(
        asked.map((one) => {
          if (isOwn) ranCommands.set(one.id, false); // Docker is asked once, until the lane runs another command
          return stopLaneCompose({
            taskId: isOwn ? one.id : `${one.id} of an earlier chat`,
            project: createLaneEnvironment({ laneId: `${sessionId}/${one.id}` }).composeProjectName,
            checkout,
            env: chat.env,
            ...(options.withinMs !== undefined ? { withinMs: options.withinMs } : {}),
            say: chat.say,
          });
        }),
      );
      return stopped.includes(true);
    },
  };
}

/** `onCommand` is called before each command that this sandbox runs. */
export function tellingCommands<T extends LocalSandbox>(sandbox: T, onCommand: () => void): T {
  const run = sandbox.run.bind(sandbox);
  sandbox.run = (command) => {
    onCommand();
    return run(command);
  };
  return sandbox;
}

function containers(count: number): string {
  return `${count} Docker Compose container${count === 1 ? "" : "s"}`;
}

/**
 * The chat's own Docker variables do not reach a lane's commands, but the user's shell profile may set them there
 * again. When the chat has some, both Dockers are asked; the labels keep either answer to this lane.
 */
function dockerEnvironments(env: NodeJS.ProcessEnv): readonly NodeJS.ProcessEnv[] {
  const passedOn = resolveChatSecretEnvNames(env);
  const withheld = DOCKER_CLIENT_VARIABLES.filter(
    (name) => env[name] !== undefined && !passedOn.includes(name),
  );
  if (withheld.length === 0) return [env];
  const laneEnv = { ...env };
  for (const name of withheld) delete laneEnv[name];
  return [laneEnv, env];
}

/** The folder on the label may be spelled through a link (`/tmp` on macOS), so both spellings of the checkout count. */
function isInsideCheckout(checkout: string, folder: string): boolean {
  const roots = [checkout];
  try {
    roots.push(realpathSync(checkout));
  } catch {
    // The checkout is already gone; its own spelling is left.
  }
  return (
    path.isAbsolute(folder) &&
    roots.some((root) => {
      const relative = path.relative(root, folder);
      return (
        relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    })
  );
}

interface DockerAnswer {
  readonly stdout: string;
  /** There is no Docker, or the one of this computer does not run or is closed to this person: the lane had none either. */
  readonly missing: boolean;
  readonly error?: string;
}

/** Docker's words when nobody answers at the socket or pipe of this computer. A Docker elsewhere has an address in its words. */
const HAS_NO_DOCKER_HERE =
  /(?:cannot|failed to|unable to) connect\b[^\n]*\b(?:unix|npipe):|permission denied[^\n]*\bunix:|error during connect:[^\n]*[\\/]pipe[\\/]/iu;

function runDocker(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  killAtTimeout: boolean,
): Promise<DockerAnswer> {
  return new Promise((resolve) => {
    // Not in the checkout: a relative PATH entry must not pick a program the lane wrote.
    const child = execFile(
      "docker",
      [...args],
      { cwd: path.parse(process.cwd()).root, env, windowsHide: true },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        if (error === null) return resolve({ stdout, missing: false });
        const said = stderr.split(/\r?\n/u).find((line) => line.trim() !== "") ?? error.message;
        resolve({
          stdout: "",
          missing: error.code === "ENOENT" || HAS_NO_DOCKER_HERE.test(stderr),
          error: printableLine(said.trim()).slice(0, 240),
        });
      },
    );
    const timer = setTimeout(() => {
      // Docker goes on stopping what it was asked to stop, so only a listing is ended.
      if (killAtTimeout) child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve({
        stdout: "",
        missing: false,
        error: `Docker did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s`,
      });
    }, timeoutMs);
  });
}
