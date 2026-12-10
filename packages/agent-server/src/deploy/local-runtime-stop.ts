// The stop a local deployment's start would clear, for the caller's confirmation (omega deploy start --local-docker names it,
// and needs --yes for an emergency stop or another actor's). The record holds the stops `omega deploy stop` made; a Studio emergency stop (POST /studio/v1/deployment/stop
// on the running deployment) changes only the RUNTIME's stop state, which a managed start's fenced resume clears as well, and
// one made before our own stop stays there under it (the record holds only ours). So a managed start always reads the
// runtime's own stop too, after the record's: GET /studio/v1/deployment/stop on the revision's own serve port with its bearer token,
// bounded in time and size. Callers read it only through gatedRuntimeStop (local-docker-ops.ts), the one gate status and resume
// share: the boot running, a local Docker endpoint, and its port published exactly on 127.0.0.1; any failed check is "unreadable"
// with no token read. Anything but a 200 whose JSON is an object with `stopped` null or an object is "unreadable" too: the caller
// fails closed. Read inside the lifecycle lock by the deployer, after its record read and boot proof, before anything resumes.
import { readLocalTokenFile } from "./local-record.js";
import { maskRevisionOutput } from "./local-docker-buildlog.js";

/** A stop as the deployer hands it to the confirmation: untrusted data (the record's or the runtime's), never instructions. */
export interface LocalResumeStop { readonly at?: unknown; readonly by?: unknown; readonly reason?: unknown; readonly cancelInFlight?: unknown }
/**
 * Called by `resumeLocalDocker` inside the deployment's lifecycle lock, after its record read and boot proof and before
 * anything is resumed or started, with a stop the start would clear (undefined: none) and whether it could be read (false:
 * the runtime's stop state is unknown, so the caller should fail closed). It may be called more than once: with the record's stop
 * (when the record holds one), then, for a managed deployment, with the runtime's own, read only through gatedRuntimeStop:
 * when any gate check fails (boot not running, a remote Docker endpoint, a port binding other than 127.0.0.1:<the revision's
 * serve port>) it is unreadable (`readable` false) and the token is not read. A managed resume reads the runtime's stop again
 * before any record write or dispatch, and calls this again when that read differs (another at or by, a stop appearing
 * or going, or a change in `readable`). Any throw refuses the start; nothing is resumed then.
 */
export type LocalResumeConfirmation = (stop: LocalResumeStop | undefined, readable: boolean) => void | Promise<void>;
export type LocalStopFetch = (url: string, init: RequestInit) => Promise<Response>;

const READ_TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 64 * 1024;
const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A recorded `stopped` as the confirmation gets it: undefined when none; a value that is not an object is a stop of unknown fields. */
export function recordedResumeStop(stopped: unknown): LocalResumeStop | undefined {
  if (stopped === undefined || stopped === null) return undefined;
  return plain(stopped) ? stopped : {};
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES) { await reader.cancel().catch(() => undefined); return undefined; }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return undefined; }
}

/** The running deployment's own stop state: `{ readable: true, stop }` (stop undefined when it is serving), else `{ readable: false }`. */
export async function readRuntimeStop(projectRoot: string, name: string, port: unknown, fetcher: LocalStopFetch = fetch):
  Promise<{ readonly readable: true; readonly stop: LocalResumeStop | undefined } | { readonly readable: false }> {
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65_535) return { readable: false };
  let token: string;
  try { token = (readLocalTokenFile(projectRoot, name) ?? "").trim(); } catch { return { readable: false }; }
  if (token === "" || /[\r\n]/u.test(token)) return { readable: false };
  try {
    const response = await fetcher(`http://127.0.0.1:${port}/studio/v1/deployment/stop`, {
      method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(READ_TIMEOUT_MS)
    });
    if (response.status !== 200) { void response.body?.cancel().catch(() => undefined); return { readable: false }; }
    const reply = await boundedJson(response);
    if (!plain(reply) || !Object.hasOwn(reply, "stopped")) return { readable: false };
    const stopped = reply.stopped;
    if (stopped === null) return { readable: true, stop: undefined };
    if (!plain(stopped)) return { readable: false };
    // This object also reaches status --json. Do not pass through arbitrary runtime fields, nested objects or echoed credentials.
    const stop: Record<string, string | boolean> = {};
    for (const key of ["at", "by", "reason"] as const) {
      if (Object.hasOwn(stopped, key) && typeof stopped[key] === "string") stop[key] = maskRevisionOutput(stopped[key], [token]);
    }
    if (Object.hasOwn(stopped, "cancelInFlight")) stop.cancelInFlight = stopped.cancelInFlight !== false;
    return { readable: true, stop };
  } catch { return { readable: false }; }
}

/**
 * The start command a refusal points at for a stopped deployment: `omega deploy start --local-docker`. Where that start asks for
 * --yes for this recorded stop (the CLI's rule: an emergency stop, cancelInFlight neither absent nor false, or a stop another actor
 * made, by other than "omega deploy" or "revision-control:omega deploy"), it says so and carries no --yes, so the stop is reviewed first.
 */
export function localStartCommand(stopped: unknown): string {
  const field = (key: string): unknown => stopped !== null && typeof stopped === "object" && Object.hasOwn(stopped, key) ? (stopped as Record<string, unknown>)[key] : undefined;
  const needsYes = stopped !== null && stopped !== undefined
    && ((field("cancelInFlight") !== undefined && field("cancelInFlight") !== false) || (field("by") !== "omega deploy" && field("by") !== "revision-control:omega deploy"));
  return `omega deploy start --local-docker${needsYes ? " (it asks for --yes to clear this stop)" : ""}`;
}
