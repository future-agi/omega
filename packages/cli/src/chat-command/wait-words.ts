/**
 * Without the busy line of a terminal, a turn that waits says on stderr what it waits for: after a minute, then every two minutes.
 * A model on one's own server may load for an hour, and a command may have a limit of ten minutes. To the program that
 * started the chat both looked like one that hangs. stdout, `--json` and the exit code stay as they are.
 */
import type { TraceEvent } from "@omega/core";
import { waitInWords } from "../chat/asked-wait.js";
import type { ChatToolCallRecord } from "../chat/types.js";
import { displayText } from "../display-cut.js";
import { ownField } from "../own-fields.js";

/** A little more than a minute: a command that has the usual limit of one minute has ended by then. */
const WAITS = { firstMs: 65_000, everyMs: 120_000, silentMs: 10_000 };

export interface WaitWords {
  readonly trace: (event: TraceEvent) => void;
  /** The model has sent a part of its answer. `isShown`: whoever reads the output has seen it. */
  readonly heard: (isShown: boolean) => void;
  readonly stop: () => void;
}

interface Wait {
  /** "the model at api.openai.com", "the command `npm test`" */
  readonly what: string;
  /** What follows the time, "" for nothing. */
  readonly limit: string;
  since: number;
  heardAt?: number;
}

export function createWaitWords(
  say: (line: string) => void,
  calls: () => readonly ChatToolCallRecord[],
  waits = WAITS,
): WaitWords {
  let runId: string | undefined;
  let model: Wait | undefined;
  const tools = new Map<string, Wait>();
  let timer: NodeJS.Timeout | undefined;
  let told: Wait | undefined;

  // The command that runs longest. The model waits for it, not the other way round.
  const current = (): Wait | undefined => tools.values().next().value ?? model;
  const next = (): void => {
    clearTimeout(timer);
    const wait = current();
    if (wait === undefined) return;
    const due = wait === told ? waits.everyMs : wait.since + waits.firstMs - Date.now();
    timer = setTimeout(() => {
      told = wait;
      const isComing = Date.now() - (wait.heardAt ?? 0) < waits.silentMs;
      say(
        `Still ${isComing ? "receiving the answer of" : "waiting for"} ${wait.what}, ${lasting(wait)}.${wait.limit}\n`,
      );
      next();
    }, due);
    timer.unref();
  };
  /** Only a wait that has begun or ended starts the clock again, not each part of an answer. */
  const change = (act: () => void): void => {
    const before = current();
    act();
    if (current() !== before) next();
  };

  return {
    trace: (event) => {
      // A helper's own requests are a part of the tool that runs it.
      if (event.kind === "model.requested" && tools.size === 0) runId = event.runId;
      if (event.runId !== runId) return;
      const id = String(event.data["callId"]);
      change(() => {
        if (event.kind === "model.requested") {
          model = { what: modelIn(event), limit: "", since: Date.now() };
        } else if (event.kind === "model.responded") {
          model = undefined;
        } else if (event.kind === "tool.started") {
          const call = calls().find((one) => one.id === id);
          tools.set(id, { ...toolIn(String(event.data["name"]), call), since: Date.now() });
        } else if (event.kind === "tool.finished") {
          tools.delete(id);
        }
      });
    },
    heard: (isShown) => {
      if (model === undefined) return;
      model.heardAt = Date.now();
      if (!isShown) return;
      model.since = model.heardAt;
      told = undefined;
      if (current() === model) next();
    },
    stop: () => {
      clearTimeout(timer);
      tools.clear();
      model = undefined;
    },
  };
}

/** Whole minutes that have passed: `waitInWords` rounds up. */
const lasting = (wait: Wait): string =>
  waitInWords(Math.max(1, Math.floor((Date.now() - wait.since) / 60_000)) * 60_000);

/** A limit as it is: 0 is none, and `waitInWords` makes two minutes of 90 s. */
function limitInWords(ms: number): string {
  if (ms === 0) return " It has no time limit.";
  return ` It is stopped after ${ms % 60_000 === 0 ? waitInWords(ms) : `${Math.round(ms / 1_000)} s`}.`;
}

function modelIn({ data }: TraceEvent): string {
  const { serverAddress: address, serverPort: port, model } = data;
  if (typeof address !== "string") return `the model ${displayText(String(model), { max: 80 })}`;
  return `the model at ${displayText(address, { max: 80 })}${port === 443 ? "" : `:${port}`}`;
}

function toolIn(
  name: string,
  call: ChatToolCallRecord | undefined,
): { readonly what: string; readonly limit: string } {
  const { command, timeoutMs } = (call && ownField(call, "arguments")) ?? {};
  if (typeof command !== "string")
    return { what: `the tool ${displayText(name, { max: 80 })}`, limit: "" };
  const line = displayText(command, { max: 80, suffix: "…" });
  return {
    what: `the command \`${line}\``,
    limit: typeof timeoutMs === "number" ? limitInWords(timeoutMs) : "",
  };
}
