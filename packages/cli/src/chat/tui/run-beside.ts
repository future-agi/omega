import { headOf } from "../cell-width.js";
import { redactSensitiveText } from "../local-diagnostics.js";
import { runningName } from "./command-words.js";
import type { DoneStep, Run } from "./run-state.js";
import { commandAtStart, STOPS_A_JOB } from "./run-tested.js";

/** An address on this computer, as an answer writes it. */
const OWN_ADDRESS =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?:\/[^\s<>()[\]`"'*|]*)?/giu;
/** The port of a server in its own command: `http.server 4973`, `PORT=4973`, `--port 4973`. */
const PORT_IN_COMMAND = /(?<![\w.-])\d{2,5}(?![\w.-]*\w)/gu;
/** In what it prints a number is a port only where it says so: `http://localhost:4973`, `listening on port 4973`, `on :4973`. */
const PORT_PRINTED =
  /(?:\bhttps?:\/\/[^\s/:]+:|\b(?:ports?|listening(?: (?:on|at))?|ready on|running on|started on|on)\s*[:=]?\s*:?)(\d{2,5})(?!\d|[\w.-]*\w)/giu;
/** Colours, as the terminal gets them and as a result in JSON writes them. */
const COLOURS = /(?:\u001b|\\u001b|\\x1b)\[[\d;]*m/giu;

function portsPrinted(text: string): readonly string[] {
  return [...text.replace(COLOURS, "").matchAll(PORT_PRINTED)].map(([, port]) => port!);
}

const jobIn = (receipt: string | undefined): string | undefined =>
  /"jobId":\s*"([\w-]+)"/u.exec(receipt ?? "")?.[1];

interface Running {
  readonly name: string;
  /** The ports that it named itself, in its command or in what it printed. */
  readonly ports: Set<string>;
}

/** The longest name of a command in a sentence. */
const NAME_CELLS = 60;

/** As the row at the bottom names it while it runs. */
function inWords({ about, command }: DoneStep): string {
  const name = redactSensitiveText(runningName(command?.line ?? about));
  return headOf(name, NAME_CELLS) === name ? name : `${headOf(name, NAME_CELLS - 1)}…`;
}

/**
 * The commands that Omega started beside the chat, by their words. When it stops one again, the row below the answer says
 * so and stays: the answer may name the address of a server that is gone.
 */
export class Beside {
  private readonly running = new Map<string, Running>();

  /** `receipt` is the result of the step. */
  note(run: Run, tool: string, done: DoneStep, receipt: string | undefined): void {
    const job = jobIn(receipt);
    if (job === undefined || done.end.state !== "ok") return;
    if (done.kind === "run" && /"background":\s*true/u.test(receipt!)) {
      const name = inWords(done);
      this.running.set(job, {
        name,
        ports: new Set([...(done.about.match(PORT_IN_COMMAND) ?? []), ...portsPrinted(receipt!)]),
      });
      run.stoppedBeside.delete(name);
      return;
    }
    const one = this.running.get(job);
    if (one === undefined) return;
    if (!STOPS_A_JOB.test(tool)) {
      for (const port of portsPrinted(receipt!)) one.ports.add(port);
      return;
    }
    this.running.delete(job);
    // One that had ended by itself was not stopped, and with another one of the same words nobody knows which is meant.
    if (!/"state":\s*"killed"/u.test(receipt!)) return;
    if ([...this.running.values()].some(({ name }) => name === one.name)) return;
    run.stoppedBeside.set(one.name, one.ports);
  }

  /** Undefined when the row above it says all of it. `npm start was stopped. Start it again to open http://localhost:4973/greeting` */
  words(run: Run, answer: string): string | undefined {
    const names = [...run.stoppedBeside.keys()];
    if (names.length === 0) return undefined;
    const who =
      names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
    // Only an address of its own: another one in the answer can belong to a server that Omega never stopped.
    const ports = names.length === 1 ? run.stoppedBeside.get(names[0]!)! : new Set<string>();
    const address = [...answer.matchAll(OWN_ADDRESS)]
      .find(([, port]) => ports.has(port!))?.[0]
      .replace(/[.,;:!?]+$/u, "");
    const again = address === undefined ? undefined : `Start it again to open ${address}`;
    if (onlyStopped(run)) return again;
    const stopped = `${commandAtStart(who)} ${names.length === 1 ? "was" : "were"} stopped`;
    return again === undefined ? stopped : `${stopped}. ${again}`;
  }
}

/** To stop one command was all that was done: `Stopped npm start`. */
export function onlyStopped(run: Run): boolean {
  return run.stoppedBeside.size === 1 && run.steps - run.ownSteps === 1;
}
