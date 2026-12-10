// A stand-in for the reporting service that "Recover a crashed process" publishes to. Each call
// appends one line to a log file, so the check can see what the killed process and the rerun sent.
// In "hangs" mode the call never returns, which is where the check kills the process.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

let logFile: string | undefined;
let mode: "answers" | "hangs" = "answers";

export function useServiceLog(file: string, next: typeof mode = "answers"): void {
  logFile = file;
  mode = next;
}

export function published(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string);
}

export const reports = {
  async publish(text: string) {
    if (logFile === undefined) throw new Error("call useServiceLog(file) first");
    appendFileSync(logFile, `${JSON.stringify(text)}\n`);
    if (mode === "hangs") await new Promise(() => setInterval(() => {}, 1_000));
    return { published: true };
  }
};
