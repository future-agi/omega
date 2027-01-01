/**
 * Who speaks, said once: what the person wrote is a block of its own, and everything after it is Omega's, until they write again. So the
 * star of Omega stands once in a turn, beside the first thing that is really drawn.
 */
import type { TuiMessage } from "./types.js";

type IsDrawn = (message: TuiMessage) => boolean;

/** What the start had to say comes when the chat is ready, and that can be behind the person's first message: it answers nothing. */
const isOfStart = ({ id }: TuiMessage): boolean => /^(?:before-chat|start-safety)-/u.test(id);

/** What was done stands between the two, with the sign of a row that opens: the star belongs to the first words of Omega after it. */
const isWork = ({ id }: TuiMessage): boolean => id.startsWith("run-closed-");

/** Omega begins to speak where the person has just spoken, or with the first answer or step of a chat. A notice of the start or a linked steer receipt is nobody's. */
const opens = (message: TuiMessage, isAfterPerson: boolean): boolean =>
  message.steerEchoId === undefined &&
  !isOfStart(message) &&
  !isWork(message) &&
  (isAfterPerson || message.role === "assistant" || message.role === "tool");

/** The messages beside which the star stands. */
export function omegaBegins(
  messages: readonly TuiMessage[],
  isDrawn: IsDrawn,
): ReadonlySet<TuiMessage> {
  const begins = new Set<TuiMessage>();
  let speaker: "person" | "omega" | undefined;
  for (const message of messages) {
    if (message.role === "user") speaker = "person";
    else if (speaker !== "omega" && isDrawn(message) && opens(message, speaker === "person")) {
      begins.add(message);
      speaker = "omega";
    }
  }
  return begins;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (value: number): string => String(value).padStart(2, "0");

/** When something was said, as short as it is clear: `21:37` today, `26 Dec, 21:37` before, with the year when it was another one. */
export function timeSaid(at: number | undefined, now: number = Date.now()): string | undefined {
  if (at === undefined || !Number.isFinite(at)) return undefined;
  const [then, today] = [new Date(at), new Date(now)];
  const clock = `${two(then.getHours())}:${two(then.getMinutes())}`;
  if (then.toDateString() === today.toDateString()) return clock;
  const year = then.getFullYear() === today.getFullYear() ? "" : ` ${then.getFullYear()}`;
  return `${then.getDate()} ${MONTHS[then.getMonth()]}${year}, ${clock}`;
}
