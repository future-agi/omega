// A notification hook for `omega chat`. The chat runs the command you give `/notifications command`,
// with one notification's JSON appended as the last argument. This hook appends one line per
// notification to the log file named by its first argument:
//   /notifications command node notify-hook.ts notifications.log
import { appendFileSync } from "node:fs";

/** The fields of the notification JSON this hook uses (protocol `omega-notify-event/v1`). */
export interface NotifyEvent {
  readonly protocol: string;
  readonly kind: string;
  readonly message: string;
  readonly at: string;
}

export function record(log: string, payloadJson: string): NotifyEvent {
  const event = JSON.parse(payloadJson) as NotifyEvent;
  appendFileSync(log, `${event.kind}\t${event.message}\n`);
  return event;
}

export async function main() {
  return { usage: "node notify-hook.ts <log> <notification JSON>" };
}

if (process.argv[1] === import.meta.filename) record(process.argv[2]!, process.argv.at(-1)!);
