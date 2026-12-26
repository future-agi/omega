/** So many things of one chat may wait for the end of the program. */
const MOST_AT_THE_END = 50;

/**
 * A chat that does much has more than ten things to clear away when the program ends, each of them once: a draft, the folders
 * of helpers, a browser that is open. From the eleventh on Node would take them for a leak and print a warning into the chat.
 * A real leak goes on growing and is still told.
 */
export function makeRoomForExitListeners(): void {
  const most = process.getMaxListeners();
  if (most !== 0 && most < MOST_AT_THE_END) process.setMaxListeners(MOST_AT_THE_END);
}

/** What a part of this program warned about while a chat had the terminal. */
export interface ProgramWarning {
  readonly code?: string;
  readonly text: string;
}
const MOST_KEPT = 50;
const kept: ProgramWarning[] = [];
const told = new Set<string>();
let isKeeping = false;
/** Where the rows go that a person has to see at once. */
let tell = (row: string): void => void process.stderr.write(`${row}\n`);
/** Rows of the full screen from before its chat stands. */
const waiting: string[] = [];

/** The full screen draws over what others print: its chat takes these rows, also the ones that came before it stood. */
export function tellInChat(say: (row: string) => void): void {
  tell = say;
  for (const row of waiting.splice(0)) say(row);
}

/** What a person has to know at once, for what follows from it cannot be taken back: these are told in the chat. */
const TOLD_AT_ONCE: ReadonlySet<string> = new Set([
  "OMEGA_MEMORY_EMPTY_SEALED_STORE",
  "OMEGA_SANDBOX_STORE_UNLISTED",
  "OMEGA_SANDBOX_IGNORED_PATHS_UNLISTED",
  "OMEGA_FORGED_TOOLS_NOT_HELD",
  "OMEGA_SHARED_TOOLS_NOT_HELD",
]);
/** The one of Node that is told at once. It has no code. */
const CERTIFICATES = /NODE_TLS_REJECT_UNAUTHORIZED/u;
const CERTIFICATES_TEXT =
  "Certificates are not checked, because NODE_TLS_REJECT_UNAUTHORIZED is 0: your key and this chat go to whoever answers.";

/** The person sends the warnings somewhere themselves, or wants to see where they arise. */
function hasOwnPlace(): boolean {
  const given = [process.env["NODE_OPTIONS"] ?? "", ...process.execArgv].join(" ");
  return (
    (process as { traceProcessWarnings?: boolean }).traceProcessWarnings === true ||
    (process.env["NODE_REDIRECT_WARNINGS"] ?? "") !== "" ||
    given.includes("--redirect-warnings")
  );
}

/**
 * Node prints each warning of a program, its own and ours, with the number of the process and a hint for whoever wrote it. That
 * is made for a log; in a chat it would stand between the person's words. So a chat keeps them, and `/doctor` shows them. The
 * few that a person has to know at once are one plain row in the chat.
 */
export function keepProgramWarnings(inFullScreen = false): void {
  if (hasOwnPlace()) return;
  if (inFullScreen) tell = (row) => void waiting.push(row);
  for (const listener of process.listeners("warning"))
    if (listener.name === "onWarning") process.removeListener("warning", listener); // the one of Node, which prints them
  if (isKeeping) return;
  isKeeping = true;
  process.on("warning", (warning: Error & { readonly code?: unknown }) => {
    const { code, name, message } = warning;
    const text = `${typeof code === "string" ? code : name}: ${message}`
      .replace(/\s+/gu, " ")
      .slice(0, 500);
    const isTold =
      CERTIFICATES.test(message) || (typeof code === "string" && TOLD_AT_ONCE.has(code));
    if (isTold && !told.has(text)) {
      told.add(text);
      tell(CERTIFICATES.test(message) ? CERTIFICATES_TEXT : message.replace(/\p{C}+/gu, " "));
    }
    if (kept.length < MOST_KEPT && !kept.some((one) => one.text === text))
      kept.push({ ...(typeof code === "string" ? { code } : {}), text });
  });
}

export const programWarnings = (): readonly ProgramWarning[] => kept;
