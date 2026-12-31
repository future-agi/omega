/**
 * `omega swarm watch --swarm <hub-url> --swarm-id <id>`: the board of a swarm whose members run on other machines. It
 * follows the hub's board stream, goes on from the last event after a dropped connection, and takes the hub's snapshot
 * when it fell behind. In a terminal it is the Society Watch board; its control keys work when `OMEGA_SERVER_API_KEY`
 * holds the hub's serve token. Without a terminal it prints one line each time the counts change.
 */
import {
  createSwarmHubControl,
  localOnlyFetch,
  type SocietyRemoteControlRequest,
} from "@omega/core";
import {
  followSwarmBoard,
  societyBoardPlacement,
  SocietyBoardModel,
  SwarmBoardRefusedError,
  type SwarmBoardConnection,
} from "@omega/studio-protocol";
import type { TuiSocietyControl } from "./chat/tui/society-control.js";
import { swarmHubTarget } from "./omega-server-client.js";
import { pathSegment } from "./path-segment.js";

const DEFAULT_TOKEN_ENV = "OMEGA_SWARM_TOKEN";
/** How long `--once` waits for the hub; without it, a hub that is away is asked until the person stops. */
const ONCE_MS = 15_000;
/** Counts are printed at most this often without a terminal. */
const LINE_MS = 1_000;

export interface SwarmWatchScreenInput {
  readonly model: SocietyBoardModel;
  readonly swarmId: string;
  readonly control?: TuiSocietyControl;
  /** Calls `listener` when the board or the connection changed. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly connection: () => SwarmBoardConnection;
  /** Ends the screen, for a hub that refuses. */
  readonly signal: AbortSignal;
}

export interface SwarmWatchDeps {
  readonly fetch?: typeof fetch;
  readonly write?: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly isTty?: boolean;
  /** Resolves when following without a terminal should stop. Default: SIGINT or SIGTERM. */
  readonly stopped?: Promise<void>;
  /** Shows the board and resolves once it is closed. Tests replace it. */
  readonly open?: (input: SwarmWatchScreenInput) => Promise<void>;
  readonly retryMs?: number;
  readonly onceMs?: number;
}

export async function swarmWatchCommand(
  args: readonly string[],
  deps: SwarmWatchDeps = {},
): Promise<number> {
  const write = deps.write ?? ((text: string) => void process.stdout.write(text));
  const env = deps.env ?? process.env;
  const fail = (error: unknown, code: number): number => {
    write(`omega swarm watch: ${error instanceof Error ? error.message : String(error)}\n`);
    return code;
  };
  let target: ReturnType<typeof swarmHubTarget>;
  let token: string;
  try {
    target = swarmHubTarget(
      "omega swarm watch",
      valueOf(args, "--swarm") ?? "",
      valueOf(args, "--swarm-id"),
    );
    const tokenEnv = valueOf(args, "--token-env") ?? DEFAULT_TOKEN_ENV;
    token = env[tokenEnv]?.trim() ?? "";
    if (token === "") throw new Error(`Set ${tokenEnv} to the swarm's bearer token.`);
  } catch (error) {
    return fail(error, 2);
  }
  const { serverUrl, swarmId } = target;
  const send = localOnlyFetch(deps.fetch ?? fetch, "A remote Omega server");
  const model = new SocietyBoardModel();
  const ended = new AbortController();
  const listeners = new Set<() => void>();
  const tell = (): void => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  let connection: SwarmBoardConnection = "connecting";
  let refused: unknown;
  const following = followSwarmBoard({
    model,
    signal: ended.signal,
    onChange: tell,
    onConnection: (next) => {
      connection = next;
      tell();
    },
    connect: (lastEventId, signal) =>
      send(`${serverUrl}/swarm/v1/swarms/${pathSegment(swarmId)}/events?view=summary`, {
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${token}`,
          ...(lastEventId === undefined ? {} : { "last-event-id": lastEventId }),
        },
        signal,
      }),
    ...(deps.retryMs === undefined ? {} : { retryMs: deps.retryMs }),
  }).catch((error: unknown) => {
    refused = error;
    ended.abort();
  });

  const json = args.includes("--json");
  if (args.includes("--once")) {
    const late = setTimeout(() => {
      refused = new Error(`no swarm hub answered at ${serverUrl}.`);
      ended.abort();
    }, deps.onceMs ?? ONCE_MS);
    await new Promise<void>((resolve) => {
      ended.signal.addEventListener("abort", () => resolve(), { once: true });
      subscribe(() => {
        if (connection === "live") resolve();
      });
    });
    clearTimeout(late);
    if (refused === undefined)
      write(json ? `${JSON.stringify(boardJson(model, swarmId))}\n` : boardText(model, swarmId));
  } else if (
    !json &&
    (deps.isTty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true))
  ) {
    const operatorToken = env.OMEGA_SERVER_API_KEY?.trim();
    await (deps.open ?? openScreen)({
      model,
      swarmId,
      subscribe,
      connection: () => connection,
      signal: ended.signal,
      ...(operatorToken === undefined || operatorToken === ""
        ? {}
        : {
            control: hubBoardControl({ serverUrl, swarmId, token: operatorToken, fetchImpl: send }),
          }),
    });
  } else {
    let last = "";
    const print = (): void => {
      const line = json
        ? JSON.stringify({ ...boardJson(model, swarmId), members: undefined })
        : `${countsText(model)}\n`;
      if (line !== last && connection !== "connecting") write(json ? `${line}\n` : line);
      last = line;
    };
    const timer = setInterval(print, LINE_MS);
    await Promise.race([
      deps.stopped ?? untilSignal(),
      new Promise<void>((resolve) =>
        ended.signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
    ]);
    clearInterval(timer);
    if (refused === undefined) print();
  }
  ended.abort();
  await following;
  if (refused === undefined) return 0;
  return fail(refused, refused instanceof SwarmBoardRefusedError ? 2 : 1);
}

/** The board's control keys as calls to the hub. The hub answers what became of each; the board shows its events. */
export function hubBoardControl(
  options: Parameters<typeof createSwarmHubControl>[0],
): TuiSocietyControl {
  const hub = createSwarmHubControl(options);
  const send = (request: SocietyRemoteControlRequest): Promise<{ readonly status: string }> =>
    hub.control(request).then(
      (status) => ({ status }),
      () => ({ status: "refused" }),
    );
  const member =
    (action: "pause" | "resume" | "stop") =>
    (memberId: string): boolean => {
      void send({ scope: "member", action, memberId });
      return true;
    };
  const swarm = (action: "hold" | "release") => (): boolean => {
    void send({ scope: "swarm", action });
    return true;
  };
  return {
    pause: member("pause"),
    resume: member("resume"),
    stop: member("stop"),
    hold: swarm("hold"),
    release: swarm("release"),
    steer: (memberId, note) => send({ scope: "member", action: "steer", memberId, note }),
    retry: async (memberId) => (await send({ scope: "member", action: "retry", memberId })).status,
  };
}

async function openScreen(input: SwarmWatchScreenInput): Promise<void> {
  const { loadWithProductionReact } = await import("./chat/tui/react-production-load.js");
  const { openSwarmWatchScreen } = await loadWithProductionReact(
    () => import("./chat/tui/swarm-watch-screen.js"),
  );
  await openSwarmWatchScreen(input);
}

function boardJson(model: SocietyBoardModel, swarmId: string) {
  const view = model.view();
  return {
    swarmId,
    totals: view.totals,
    needsYou: view.needsYou.length,
    members: [...model.members.values()],
  };
}

function countsText(model: SocietyBoardModel): string {
  const { totals, rollups, needsYou } = model.view({ rows: 1 });
  const running = rollups.byStatus.find((rollup) => rollup.key === "running")?.total ?? 0;
  return `${totals.members} members · ${running} running · ${totals.done} done · ${totals.failed} failed · ${needsYou.length} need you`;
}

function boardText(model: SocietyBoardModel, swarmId: string): string {
  const members = [...model.members.values()].map(
    (member) =>
      `  ${member.status.padEnd(17)} ${member.id} · ${societyBoardPlacement(member)} · ${member.lines.at(-1)?.text ?? ""}\n`,
  );
  return `Swarm ${swarmId}: ${countsText(model)}\n${members.join("")}`;
}

function valueOf(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
