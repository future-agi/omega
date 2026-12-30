// A run that waits for a person to allow a tool call, for whoever sent its message from outside Studio: one concern. Such a run has not ended (its attempt holds the
// call), so a channel that only joins it says nothing and holds the chat's next messages until somebody decides in Studio.
// The decision is Studio's alone: a chat shows no buttons for a tool call, because in a direct chat the person who asked
// for the call would allow it.
import {
  type StudioClient,
  StudioClientError,
  type StudioRunView,
} from "@omega/studio-protocol/client";

/** What the chat is told, once per wait: neither the tool nor its input, which can hold what is not meant for the chat. */
export const CHANNEL_TOOL_WAIT_TEXT =
  "This needs an approval first. It is waiting in Studio, and I will reply here once someone has decided.";

/** Sends that line. A send that fails is one line in the server's log: the run waits all the same. */
export async function tellToolWait(
  channel: string,
  send: (text: string) => Promise<{ readonly success: boolean } | void>,
): Promise<void> {
  try {
    const sent = await send(CHANNEL_TOOL_WAIT_TEXT);
    if (sent === undefined || sent.success) return;
  } catch {
    /* said below */
  }
  process.stderr.write(`omega serve: ${channel} approval notice failed\n`);
}

const FIRST_LOOK_MS = 1_000;
const SLOWEST_LOOK_MS = 3_000;
/** Looks that may fail in a row before the channel stops looking and only joins. */
const FAILED_LOOKS = 5;

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    timer.unref();
    signal.addEventListener("abort", end, { once: true });
  });

/**
 * The run once it has ended or stopped at an approval step, or undefined when it waits for a decision on a tool call. The
 * channel then tells the chat, lets its next message through and keeps the admission; `decided` is called when no call of
 * the run waits any more, and the channel takes the admission up again and joins the run.
 */
export async function joinChannelRun(
  client: Pick<StudioClient, "join" | "getRun">,
  runId: string,
  signal: AbortSignal,
  decided: () => void,
): Promise<StudioRunView | undefined> {
  // The run itself says that it waits, so whoever may join it may look: no list of what waits, which a policy can refuse.
  const waits = async () => (await client.getRun(runId)).status === "waiting";
  let ended = false; // Only a join that answered says so.
  let broken = false;
  const join = () => {
    broken = false;
    const joining = client.join(runId);
    joining.then(
      () => (ended = true),
      () => (broken = true),
    );
    return joining;
  };
  const open = () => !ended && !broken && !signal.aborted;
  const joined = join();
  const waiting = (async () => {
    let failures = 0;
    for (let delay = FIRST_LOOK_MS; ; delay = Math.min(delay * 1.5, SLOWEST_LOOK_MS)) {
      await pause(delay, signal);
      if (!open()) return false;
      try {
        if (await waits()) {
          // A run at an approval step says so too, but then its join answers at once.
          await pause(FIRST_LOOK_MS, signal);
          return open();
        }
        failures = 0;
      } catch {
        failures += 1;
        if (failures < FAILED_LOOKS) continue;
        if (open())
          process.stderr.write(
            `omega serve: run ${runId} could not be read, so its chat is not told if a tool call waits; see omega approvals list\n`,
          );
        return false;
      }
    }
  })();
  const run = await Promise.race([joined, waiting.then((held) => (held ? undefined : joined))]);
  if (run !== undefined) return run;
  void (async () => {
    for (;;) {
      await pause(SLOWEST_LOOK_MS, signal);
      if (signal.aborted) return; // The admission stays pending for the next start.
      // Fetch gives up after five minutes without an answer. The run waits all the same and the chat was told, so join again.
      if (broken) join();
      try {
        if (ended || !(await waits())) break;
      } catch (error) {
        if (error instanceof StudioClientError && error.status === 404) break; // The run is gone.
      }
    }
    decided();
  })();
  return undefined;
}

/** How long one MCP or A2A request is held for a run that waits: such a request ends after 60 seconds. */
const REQUEST_HOLD_MS = 50_000;

/**
 * The run for a caller that holds one request open for it: once it has ended, or as it is (`held`) when it still waits for a
 * decision on a tool call shortly before the request would end with an error that says nothing.
 */
export async function joinWithinRequest(
  client: Pick<StudioClient, "join" | "getRun">,
  runId: string,
  holdMs = REQUEST_HOLD_MS,
): Promise<{ readonly run: StudioRunView; readonly held: boolean }> {
  const over = new AbortController();
  const joined = client.join(runId).finally(() => over.abort());
  const held = pause(holdMs, over.signal).then(async () => {
    if (over.signal.aborted) return undefined;
    const run = await client.getRun(runId).catch(() => undefined);
    return run?.id === runId && run.status === "waiting" ? run : undefined;
  });
  joined.catch(() => undefined);
  const waiting = await Promise.race([joined.then(() => undefined), held]);
  return { run: waiting ?? (await joined), held: waiting !== undefined };
}
