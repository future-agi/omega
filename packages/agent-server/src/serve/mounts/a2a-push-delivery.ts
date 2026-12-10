import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { pushAuthorization, type PushConfig, type PushConfigStore } from "./a2a-push.js";
import { PUSH_SIGNATURE_HEADER, signPushRequest } from "./a2a-push-signing.js";
const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key)
  ? (value as Record<string, unknown>)[key] : undefined;
/** Fail closed on invalid addresses; cover mapped/compatible and common translation forms. */
export function isBlockedPushAddress(address: string): boolean {
  if (typeof address !== "string" || address.includes("%")) return true;
  const family = isIP(address);
  if (family === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (family !== 6) return true;
  const canonical = new URL(`https://[${address}]/`).hostname.slice(1, -1);
  const [left = "", right] = canonical.split("::"), start = left.split(":").filter(Boolean), end = (right ?? "").split(":").filter(Boolean);
  const words = [...start, ...Array<string>(right === undefined ? 0 : 8 - start.length - end.length).fill("0"), ...end]
    .map((word) => Number.parseInt(word, 16));
  const first = words[0]!;
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || first >= 0xff00) return true;
  if ((first === 0x2001 && words[1] === 0) || (first === 0x64 && words[1] === 0xff9b && words[2] === 1)) return true;
  const embedded = words.slice(0, 5).every((word) => word === 0) && (words[5] === 0 || words[5] === 0xffff);
  const nat64 = first === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0);
  const offset = first === 0x2002 ? 1 : embedded || nat64 ? 6 : -1;
  return offset >= 0 && isBlockedPushAddress(`${words[offset]! >>> 8}.${words[offset]! & 255}.${words[offset + 1]! >>> 8}.${words[offset + 1]! & 255}`);
}
export type PushDnsLookup = (host: string, options: { all: true }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
export type PushPost = (url: URL, init: { headers: Headers; body: string; signal: AbortSignal; lookup: LookupFunction }) => Promise<{ status: number }>;
class BlockedAddress extends Error {}
function guardedLookup(resolve: PushDnsLookup): LookupFunction {
  return (hostname, options, callback) => resolve(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (!Array.isArray(addresses) || !addresses.length || Array.from(addresses).some((record) => {
      const address = own(record, "address");
      return typeof address !== "string" || isBlockedPushAddress(address) || own(record, "family") !== isIP(address);
    })) return callback(new BlockedAddress("Push destination refused"), "", 0);
    const family = own(options, "family"), checked = addresses.filter((record) => family !== 4 && family !== 6 || own(record, "family") === family);
    if (!checked.length) return callback(new BlockedAddress("Push destination refused"), "", 0);
    if (own(options, "all") === true) callback(null, checked);
    else callback(null, own(checked[0], "address") as string, own(checked[0], "family") as number);
  });
}
const plainHeaders = (headers: Headers): Record<string, string> => {
  const plain: Record<string, string> = {};
  headers.forEach((value, key) => { plain[key] = value; });
  return plain;
};
const defaultPost: PushPost = (url, { headers, body, signal, lookup }) => new Promise((resolve, reject) => {
  // Keep the URL hostname for TLS verification/SNI; only the socket lookup supplies checked IPs.
  const req = request(url, { method: "POST", headers: plainHeaders(headers), timeout: 10_000, signal, lookup, agent: false }, (response) => {
    let bytes = 0;
    response.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 65_536) response.destroy(new Error("Push response too large")); });
    response.once("error", reject);
    response.once("aborted", () => reject(new Error("Push response aborted")));
    response.once("end", () => resolve({ status: Number(own(response, "statusCode")) }));
  });
  req.once("error", reject);
  req.once("timeout", () => req.destroy(new Error("Push attempt timed out")));
  req.end(body); // https.request does not follow redirects. No response body is retained.
});
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(new Error("Push attempt timed out"));
      signal.addEventListener("abort", abort, { once: true });
      work().then(resolve, reject);
    });
  } finally { signal.removeEventListener("abort", abort); }
}
type Counts = { delivered: number; failed: number };
type Generation = { revision: number | undefined; denied: boolean };
/** One dispatcher per authorized store scope. Custom post adapters must use init.lookup at connection time. */
export function createPushDispatcher(deps: {
  store: PushConfigStore; post?: PushPost; lookup?: PushDnsLookup; now(): number; sleep(ms: number): Promise<void>;
  /** Optional per-attempt delivery authorization. Fails closed: false, a throw or a 10 s timeout sends nothing. */
  authorize?: (taskId: string) => Promise<boolean>;
}) {
  const tails = new Map<string, Promise<void>>(), generations = new Map<string, Generation>();
  const lookup = guardedLookup(deps.lookup ?? dnsLookup), post = deps.post ?? defaultPost;
  const unavailable = () => new Error("Push delivery unavailable");
  const allowed = async (taskId: string): Promise<boolean> => {
    // Own field only (P-POLL): an inherited Object.prototype.authorize is not a caller's hook.
    const authorize = Object.hasOwn(deps, "authorize") ? deps.authorize : undefined;
    if (authorize === undefined) return true;
    try { return await bounded(AbortSignal.timeout(10_000), () => authorize.call(deps, taskId)) === true; } catch { return false; }
  };
  async function deliver(taskId: string, config: PushConfig, revision: number | undefined, generation: Generation, body: string): Promise<boolean> {
    // Stores without revisions must return stable objects; cloned snapshots cannot prove registration identity.
    const current = () => revision === undefined ? deps.store.list(taskId).some((saved) => saved === config)
      : deps.store.revision?.(taskId, config.id) === revision;
    let url: URL, host: string, headers: Headers;
    try {
      const raw = own(config, "url");
      if (typeof raw !== "string" || /[\u0000- \u007f\\#]/.test(raw)) return false;
      url = new URL(raw); host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
      if (url.protocol !== "https:" || url.username || url.password || url.hash || /^https:\/\/[^/?#]*@/i.test(raw) ||
        host === "localhost" || host.endsWith(".localhost") || (isIP(host) !== 0 && isBlockedPushAddress(host))) return false;
      headers = new Headers({ "content-type": "application/a2a+json" });
      const token = own(config, "token"), auth = own(config, "authentication");
      if (typeof token === "string") headers.set("X-A2A-Notification-Token", token);
      if (auth !== undefined) {
        // Create's own rule, checked again: a config can reach the store without Create, and one it refuses sends nothing.
        const authorization = pushAuthorization(auth);
        if (!authorization.ok) return false;
        headers.set("Authorization", authorization.value);
      }
    } catch { return false; }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (generation.denied || !current()) return false;
      if (!(await allowed(taskId))) { generation.denied = true; return false; }
      // Authorization may await a read while this exact callback is deleted/replaced.
      if (generation.denied || !current()) return false;
      try {
        headers.set(PUSH_SIGNATURE_HEADER, signPushRequest(body, deps.now()));
        const signal = AbortSignal.timeout(10_000);
        const response = await bounded(signal, () => post(url, { headers, body, signal, lookup }));
        const status = own(response, "status");
        if (typeof status !== "number" || !Number.isInteger(status)) return false;
        if (status >= 200 && status < 300) return true;
        if (status !== 429 && !(status >= 500 && status < 600)) return false;
      } catch (error) { if (error instanceof BlockedAddress) return false; }
      if (attempt < 2) await deps.sleep(attempt === 0 ? 500 : 2000);
    }
    return false;
  }
  function notify(taskId: string, payload: unknown): Promise<Counts> {
    let body: string, generation: Generation;
    try {
      const encoded = JSON.stringify(payload);
      if (encoded === undefined) throw unavailable();
      body = encoded; // Snapshot at enqueue, not after an earlier event finishes its retries.
      const revision = deps.store.revision?.(taskId), previous = generations.get(taskId);
      generation = previous && previous.revision === revision ? previous : { revision, denied: false };
      generations.set(taskId, generation); // Only an explicit registration changes this task's generation.
    } catch { return Promise.reject(unavailable()); }
    const job = (tails.get(taskId) ?? Promise.resolve()).then(async () => {
      const counts: Counts = { delivered: 0, failed: 0 };
      // Capture every revision before awaiting any callback, not when its turn eventually arrives.
      const configs = deps.store.list(taskId).map((config) => ({ config, revision: deps.store.revision?.(taskId, config.id) }));
      for (const { config, revision } of configs) {
        const sent = await deliver(taskId, config, revision, generation, body).catch(() => false);
        if (sent) counts.delivered++; else counts.failed++;
      }
      return counts;
    }).catch(() => { throw unavailable(); });
    const tail = job.then(() => {}, () => {});
    tails.set(taskId, tail);
    void tail.then(() => { if (tails.get(taskId) === tail) tails.delete(taskId); });
    return job;
  }
  return { notify };
}
